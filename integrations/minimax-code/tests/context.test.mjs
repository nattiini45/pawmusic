// The live context read: an agent asks the open dashboard what the musician has open, and the
// server adds what is on disk so a view that lags the song is flagged instead of trusted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { cleanup, dashboard, findPython, get, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

test('the context read asks the open dashboard, adds a revision of the song on disk that changes with any write', async () => {
  const temp = await tempDir('paw-context-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: [{ beat: 8, dur: 1, pitch: 58, vel: 90 }] }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });

    const closed = await get(studio.base, '/api/context?id=demo');
    assert.equal(closed.status, 200);
    assert.equal(closed.data.connected, false);

    const song = await get(studio.base, '/api/song?id=demo');
    const commit = song.data.status.commit;
    assert.match(song.data.revision, /^[0-9a-f]{16}$/, 'the song read says which revision the dashboard loads');

    board = await dashboard(studio.port);
    board.answer(() => ({ version: 1, song: { id: 'demo', commit, revision: song.data.revision }, view: 'arrangement', track: { id: 'keys', chosenBy: 'you' }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, beatsPerBar: 4 }, ambiguity: [] }));
    const fresh = await get(studio.base, '/api/context?id=demo');
    assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
    assert.equal(fresh.data.connected, true);
    assert.deepEqual(board.seen.at(-1), { type: 'context', body: { action: 'read', id: 'demo' } });
    assert.match(fresh.data.disk.revision, /^[0-9a-f]{16}$/);
    assert.equal(fresh.data.passage.revision, fresh.data.disk.revision, 'the passage carries the song revision it was read against');
    assert.deepEqual(fresh.data.ambiguity, []);
    assert.deepEqual(fresh.data.track, { id: 'keys', chosenBy: 'you' });

    const again = await get(studio.base, '/api/context?id=demo');
    assert.equal(again.data.disk.revision, fresh.data.disk.revision, 'reading twice sees the same revision');
    const edit = await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -4 });
    assert.equal(edit.status, 200, JSON.stringify(edit.data));
    const changed = await get(studio.base, '/api/context?id=demo');
    assert.notEqual(changed.data.disk.revision, fresh.data.disk.revision, 'any write changes the revision');
    assert.equal(changed.data.passage.revision, song.data.revision, 'a view that has not reloaded keeps the revision it loaded, not the newer one on disk');
    assert.ok(changed.data.ambiguity.includes('view-behind-disk'), JSON.stringify(changed.data.ambiguity));

    const unknown = await get(studio.base, '/api/context?id=nope');
    assert.equal(unknown.status, 404);

    const journal = await get(studio.base, '/api/journal?id=demo');
    assert.ok(!JSON.stringify(journal.data).includes('context'), 'reading the context leaves no journal entry');
    assert.equal(journal.data.entries.length, 1, 'only the one gain edit is journaled');
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

const undoStates = async (root) => {
  const journal = JSON.parse(await readFile(join(root, '.paw_cache', 'undo', 'journal.json'), 'utf8'));
  return { total: journal.states.length, index: journal.index };
};

test('an edit bound to the live selection is checked at the write against the current selection and disk', async () => {
  const temp = await tempDir('paw-context-live-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    const notes = [{ beat: 8, dur: 1, pitch: 58, vel: 90 }, { beat: 12, dur: 1, pitch: 60, vel: 90 }];
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const response = await get(studio.base, '/api/song?id=demo');
    assert.equal(response.status, 200, response.data?.error?.code || 'the initial song read must succeed');
    const loaded = response.data.revision;
    assert.match(loaded, /^[0-9a-f]{16}$/);
    const selected = [{ beat: 8, dur: 1, pitch: 58, vel: 90 }];
    let view = { version: 1, tab: { tab: 't1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: { track: 'keys', count: 1, selected }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const read = (await get(studio.base, '/api/context?id=demo')).data;
    const live = { tab: read.tab.tab, songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, notes: selected, revision: read.passage.revision };
    const midi = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    const raised = midi.notes.map((n) => (n.start_beat === 8 ? { ...n, pitch: n.pitch + 2 } : n)).map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const write = (extra = {}) => post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: raised, ticks_per_beat: midi.ticks_per_beat, beforeNotes: 2, live, ...extra });
    const nothingWritten = async (before, label) => {
      assert.equal((await get(studio.base, '/api/context?id=demo')).data.disk.revision, before.revision, label + ': the song on disk is unchanged');
      assert.deepEqual(await undoStates(root), before.undo, label + ': no Undo step');
      assert.equal((await get(studio.base, '/api/journal?id=demo')).data.entries.length, before.journal, label + ': no journal entry');
    };
    const snapshot = async () => ({ revision: (await get(studio.base, '/api/context?id=demo')).data.disk.revision, undo: await undoStates(root).catch(() => null), journal: (await get(studio.base, '/api/journal?id=demo')).data.entries.length });

    let before = await snapshot();
    view = { ...view, notes: { ...view.notes, selected: [{ beat: 12, dur: 1, pitch: 60, vel: 90 }] }, passage: { ...view.passage, startBeat: 12, endBeat: 13 } };
    let res = await write();
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.error.code, 'live_selection_changed');
    await nothingWritten(before, 'selection moved after the read');

    view = { ...view, notes: { ...view.notes, selected }, passage: { ...view.passage, startBeat: 8, endBeat: 9 }, ambiguity: ['another-studio-tab'] };
    res = await write();
    assert.equal(res.status, 409);
    assert.equal(res.data.error.code, 'live_context_ambiguous');
    await nothingWritten(before, 'two Studio windows in front');

    view = { ...view, ambiguity: [], tab: { ...view.tab, tab: 't2' } };
    res = await write();
    assert.equal(res.data.error.code, 'live_selection_changed', 'another tab answering is not the view the agent read');
    view = { ...view, tab: { ...view.tab, tab: 't1' }, pending: { unsavedNotes: true }, ambiguity: ['unsaved-notes'] };
    res = await write();
    assert.equal(res.data.error.code, 'live_context_ambiguous');
    await nothingWritten(before, 'unsaved notes in the roll');

    const other = await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -6 });
    assert.equal(other.status, 200, 'an explicit-target edit without a live binding is unchanged');
    view = { ...view, pending: { unsavedNotes: false }, ambiguity: [] };
    before = await snapshot();
    res = await write();
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.error.code, 'stale_context', 'the dashboard still shows the selection, but the disk moved on underneath it');
    await nothingWritten(before, 'an intervening write');

    const fresh = (await get(studio.base, '/api/song?id=demo&fresh=1')).data.revision;
    view = { ...view, song: { ...view.song, revision: fresh }, playhead: { songBeat: 6.5 } };
    const reread = (await get(studio.base, '/api/context?id=demo')).data;
    assert.deepEqual(reread.ambiguity, []);
    live.revision = reread.passage.revision;
    before = await snapshot();
    res = await write();
    assert.equal(res.status, 200, JSON.stringify(res.data) + ' (the playhead moving is not a change of selection)');
    const after = await snapshot();
    assert.notEqual(after.revision, before.revision);
    assert.equal(after.journal, before.journal + 1);
    assert.equal(after.undo.index, before.undo.index + 1, 'one Undo step');
    const undo = await post(studio.base, '/api/undo', { id: 'demo' });
    assert.equal(undo.status, 200, JSON.stringify(undo.data));
    assert.equal((await get(studio.base, '/api/context?id=demo')).data.disk.revision, before.revision, 'Undo restores the song exactly');
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a draft note the saved file does not have is never a ready live binding, while an unchanged selection still binds', async () => {
  const temp = await tempDir('paw-context-draft-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    const notes = [{ beat: 8, dur: 1, pitch: 59, vel: 90 }, { beat: 12, dur: 1, pitch: 60, vel: 90 }];
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const loaded = (await get(studio.base, '/api/song?id=demo')).data.revision;
    const draft = { beat: 8, dur: 1, pitch: 58, vel: 90, ch: 0, track: 0 };
    const savedBar1 = { beat: 8, dur: 1, pitch: 59, vel: 90, ch: 0, track: 0 };
    const unchanged = { beat: 12, dur: 1, pitch: 60, vel: 90, ch: 0, track: 0 };
    const viewFor = (selected) => {
      const startBeat = Math.min(...selected.map((n) => n.beat));
      const endBeat = Math.max(...selected.map((n) => n.beat + n.dur));
      return { version: 1, tab: { tab: 't1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
        notes: { track: 'keys', count: selected.length, truncated: false, selected, span: { startBeat, endBeat } },
        passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat, endBeat, startBar: startBeat / 4, endBar: endBeat / 4, beatsPerBar: 4 },
        pending: { unsavedNotes: false, saveFailed: false, loading: false }, ambiguity: [] };
    };
    const snapshot = async () => ({ revision: (await get(studio.base, '/api/context?id=demo')).data.disk.revision, undo: await undoStates(root), journal: (await get(studio.base, '/api/journal?id=demo')).data.entries.length });
    board = await dashboard(studio.port);
    // The roll shows a draft (8:58) the saved file does not have (8:59), with no pending-save flag set.
    board.answer(() => viewFor([draft]));
    let read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.equal(read.live, null, 'a draft note is not a ready binding: ' + JSON.stringify(read.live));
    assert.deepEqual(read.liveUnavailable, ['unsaved-notes']);
    assert.ok(read.ambiguity.includes('unsaved-notes'), JSON.stringify(read.ambiguity));

    // Unchanged notes elsewhere on the track still bind while the draft exists.
    board.answer(() => viewFor([unchanged]));
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.ok(read.live, JSON.stringify(read.liveUnavailable));
    assert.deepEqual(read.live.notes, [unchanged]);
    assert.deepEqual(read.liveUnavailable, []);
    assert.deepEqual(read.ambiguity, []);
    const bar4Live = read.live;

    // A mixed selection with the draft refuses as a whole.
    board.answer(() => viewFor([draft, unchanged]));
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.equal(read.live, null);
    assert.deepEqual(read.liveUnavailable, ['unsaved-notes']);

    // Loop scope: a loop binds only when the roll's notes in its bars are the saved notes; draft keys refuse it and are not echoed back.
    const keyOf = (n) => [Math.round(n.beat * 1e4), Math.round(n.dur * 1e4), n.pitch, n.vel, n.ch ?? 0, n.track ?? 0].join('|');
    const loopView = (rollKeys) => ({ version: 1, tab: { tab: 't1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 }, track: { id: 'keys', chosenBy: 'you' }, notes: null,
      passage: { source: 'loop', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 10, startBar: 2, endBar: 2.5, beatsPerBar: 4, roll: rollKeys },
      pending: { unsavedNotes: false, saveFailed: false, loading: false }, ambiguity: [] });
    board.answer(() => loopView([keyOf(savedBar1)]));
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.ok(read.live, JSON.stringify(read.liveUnavailable));
    assert.equal(read.live.source, 'loop');
    assert.deepEqual(read.live.notes, []);
    assert.equal(read.passage.roll, undefined, 'the roll keys are not echoed back to the agent');
    board.answer(() => loopView([keyOf(draft)]));
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.equal(read.live, null, 'a draft in the loop bars is not a ready loop binding');
    assert.deepEqual(read.liveUnavailable, ['unsaved-notes']);
    board.answer(() => loopView([]));
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.equal(read.live, null, 'a saved note the roll does not show in the loop bars also refuses the loop');
    assert.deepEqual(read.liveUnavailable, ['unsaved-notes']);

    // A hand-made binding naming the draft note is refused at the write (the passage cannot be confirmed) and writes nothing.
    const midi = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    const rows = midi.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const drafted = rows.map((n) => (n.beat === 8 ? { ...n, pitch: 58 } : n));
    board.answer(() => viewFor([draft]));
    const beforeCrafted = await snapshot();
    const craftedLive = { tab: 't1', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, notes: [draft], revision: loaded };
    let res = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: drafted, ticks_per_beat: midi.ticks_per_beat, beforeNotes: rows.length, live: craftedLive });
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.error.code, 'live_context_ambiguous', 'a passage whose notes are not the saved ones is not confirmed');
    assert.deepEqual(await snapshot(), beforeCrafted, 'the refused draft write changed nothing');

    // Once the selection is what the saved file has again, the binding returns and writes; one Undo reverts it.
    board.answer(() => viewFor([savedBar1]));
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.ok(read.live, JSON.stringify(read.liveUnavailable));
    assert.deepEqual(read.live.notes, [savedBar1]);
    const before = await snapshot();
    board.answer(() => viewFor([unchanged]));
    res = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: rows.map((n) => (n.beat === 12 ? { ...n, pitch: 62 } : n)), ticks_per_beat: midi.ticks_per_beat, beforeNotes: rows.length, live: bar4Live });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const after = await snapshot();
    assert.notEqual(after.revision, before.revision);
    assert.equal(after.journal, before.journal + 1);
    assert.equal(after.undo.index, before.undo.index + 1, 'one Undo step');
    const undo = await post(studio.base, '/api/undo', { id: 'demo' });
    assert.equal(undo.status, 200, JSON.stringify(undo.data));
    assert.equal((await get(studio.base, '/api/context?id=demo')).data.disk.revision, before.revision, 'Undo restores the song exactly');
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a bound MIDI write may change notes only inside the passage it was bound to', async () => {
  const temp = await tempDir('paw-context-scope-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    const notes = [{ beat: 8, dur: 1, pitch: 58, vel: 90 }, { beat: 12, dur: 1, pitch: 60, vel: 90 }];
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const loaded = (await get(studio.base, '/api/song?id=demo')).data.revision;
    const selected = [{ beat: 8, dur: 1, pitch: 58, vel: 90 }];
    const view = { version: 1, tab: { tab: 't1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: { track: 'keys', count: 1, selected }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, startBar: 2, endBar: 2.25 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const read = (await get(studio.base, '/api/context?id=demo')).data;
    const live = { tab: read.tab.tab, songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, notes: selected, revision: read.passage.revision };
    const midi = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    const asPayload = (list) => list.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const write = (list) => post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: asPayload(list), ticks_per_beat: midi.ticks_per_beat, beforeNotes: 2, live });
    const journalLength = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries.length;
    const before = { journal: await journalLength(), undo: await undoStates(root).catch(() => null) };

    for (const [label, list] of [
      ['a note outside the passage raised', midi.notes.map((n) => (n.start_beat === 12 ? { ...n, pitch: n.pitch + 2 } : n))],
      ['a note outside the passage deleted', midi.notes.filter((n) => n.start_beat !== 12)],
      ['a note added outside the passage', [...midi.notes, { ...midi.notes[0], start_beat: 4 }]],
    ]) {
      const res = await write(list);
      assert.equal(res.status, 409, label + ': ' + JSON.stringify(res.data));
      assert.equal(res.data.error.code, 'live_payload_outside', label);
      assert.equal((await get(studio.base, '/api/context?id=demo')).data.disk.revision, live.revision, label + ': nothing written');
      assert.equal(await journalLength(), before.journal, label + ': no journal entry');
      assert.deepEqual(await undoStates(root).catch(() => null), before.undo, label + ': no Undo step');
    }

    const inside = await write([...midi.notes.map((n) => (n.start_beat === 8 ? { ...n, pitch: n.pitch + 2 } : n)), { ...midi.notes[0], start_beat: 8.5, dur_beat: 0.5 }]);
    assert.equal(inside.status, 200, 'changing and adding notes inside the passage is the bound edit: ' + JSON.stringify(inside.data));
    assert.equal(await journalLength(), before.journal + 1);
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a bound review choice cannot change notes outside the selection, while a choice inside it writes', async () => {
  const temp = await tempDir('paw-context-bound-choice-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    const rows = [{ beat: 8, dur: 1, pitch: 58, vel: 90 }, { beat: 12, dur: 1, pitch: 60, vel: 90 }];
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: rows }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const before = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data;
    const payload = (list) => list.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const notes = payload(before.to_json.notes);
    const saved = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: notes.map((n) => (n.beat === 12 ? { ...n, pitch: 62 } : n)), cc: before.to_json.cc, wheel: before.to_json.wheel, ticks_per_beat: before.to_json.ticks_per_beat, beforeNotes: notes.length });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    const reviewed = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data;
    const loaded = (await get(studio.base, '/api/song?id=demo&fresh=1')).data.revision;

    const selected = [{ beat: 8, dur: 1, pitch: 58, vel: 90, ch: 0, track: 0 }];
    const view = { version: 1, tab: { tab: 't1', load: 'l1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: { track: 'keys', count: 1, selected }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.deepEqual(read.ambiguity, []);
    const live = { tab: read.tab.tab, songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, notes: selected, revision: read.passage.revision };
    const choice = (draft) => post(studio.base, '/api/midi', {
      id: 'demo', track: 'keys', notes: draft, base: before.file_sha, expect_file_sha: reviewed.file_sha, choice: 'mine',
      cc: reviewed.to_json.cc, wheel: reviewed.to_json.wheel, ticks_per_beat: reviewed.to_json.ticks_per_beat, beforeNotes: 2, live,
    });
    const snapshot = async () => ({ revision: (await get(studio.base, '/api/context?id=demo')).data.disk.revision, journal: (await get(studio.base, '/api/journal?id=demo')).data.entries.length, undo: await undoStates(root).catch(() => null) });

    let now = await snapshot();
    const outside = await choice(payload(reviewed.to_json.notes).map((n) => (n.beat === 12 ? { ...n, pitch: 64 } : n)));
    assert.equal(outside.status, 409, 'changing a note outside the selected note is refused: ' + JSON.stringify(outside.data));
    assert.equal(outside.data.error.code, 'live_payload_outside');
    assert.deepEqual(await snapshot(), now, 'the refused choice writes nothing, journals nothing and adds no Undo step');

    const inside = await choice(payload(reviewed.to_json.notes).map((n) => (n.beat === 8 ? { ...n, pitch: 60 } : n)));
    assert.equal(inside.status, 200, 'a bound choice changing only the selected note writes: ' + JSON.stringify(inside.data));
    assert.equal(inside.data.written, true);
    const after = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json.notes.map((n) => [n.start_beat, n.pitch]);
    assert.deepEqual(after, [[8, 60], [12, 62]], 'the selected note changed and the saved separate edit outside it stayed');
    now = await snapshot();
    assert.equal(now.journal, 2, 'the agent save and the bound choice each add one journal row');
    const undo = await post(studio.base, '/api/undo', { id: 'demo' });
    assert.equal(undo.status, 200, JSON.stringify(undo.data));
    assert.deepEqual((await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json.notes.map((n) => [n.start_beat, n.pitch]), [[8, 58], [12, 62]], 'Undo restores the saved notes before the bound choice');
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a bound MIDI write keeps controllers and bends outside the passage, and refuses values out of MIDI range', async () => {
  const temp = await tempDir('paw-context-controls-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    const notes = [{ beat: 8, dur: 1, pitch: 58, vel: 90 }, { beat: 12, dur: 1, pitch: 60, vel: 90 }];
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const seeded = await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1');
    const cc = [{ beat: 2, ch: 0, track: 0, control: 1, value: 40 }, { beat: 8.5, ch: 0, track: 0, control: 1, value: 70 }, { beat: 13, ch: 0, track: 0, control: 11, value: 100 }];
    const wheel = [{ beat: 3, ch: 0, track: 0, pitch: 1200 }, { beat: 8.25, ch: 0, track: 0, pitch: -2000 }, { beat: 14, ch: 0, track: 0, pitch: 4000 }];
    const asPayload = (list) => list.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const tpb = seeded.data.to_json.ticks_per_beat;
    const seed = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: asPayload(seeded.data.to_json.notes), cc, wheel, ticks_per_beat: tpb, beforeNotes: 2 });
    assert.equal(seed.status, 200, JSON.stringify(seed.data));
    const midi = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    assert.deepEqual(midi.cc.map((c) => [c.beat, c.control, c.value]), cc.map((c) => [c.beat, c.control, c.value]));
    assert.deepEqual(midi.wheel.map((w) => [w.beat, w.pitch]), wheel.map((w) => [w.beat, w.pitch]));

    const loaded = (await get(studio.base, '/api/song?id=demo&fresh=1')).data.revision;
    const selected = [{ beat: 8, dur: 1, pitch: 58, vel: 90, ch: 0, track: 0 }];
    const view = { version: 1, tab: { tab: 't1', load: 'l1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: { track: 'keys', count: 1, selected }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, startBar: 2, endBar: 2.25 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.deepEqual(read.ambiguity, []);
    const live = { tab: read.tab.tab, songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, notes: selected, revision: read.passage.revision };
    const write = (controls) => post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: asPayload(midi.notes), ticks_per_beat: tpb, beforeNotes: 2, live, ...controls });
    const journalLength = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries.length;
    const journal = await journalLength();
    const at = (list, beat, change) => list.map((e) => (e.beat === beat ? { ...e, ...change } : e));

    for (const [label, controls, code] of [
      ['a controller outside the passage changed', { cc: at(cc, 13, { value: 101 }), wheel }, 'live_payload_outside'],
      ['every controller and bend left out of the write', {}, 'live_payload_outside'],
      ['a bend outside the passage changed', { cc, wheel: at(wheel, 3, { pitch: 1300 }) }, 'live_payload_outside'],
      ['a bend added outside the passage', { cc, wheel: [...wheel, { beat: 15, ch: 0, track: 0, pitch: 100 }] }, 'live_payload_outside'],
      ['a controller value above 127 inside the passage', { cc: at(cc, 8.5, { value: 128 }), wheel }, 'invalid_value'],
      ['a bend above 8191 inside the passage', { cc, wheel: at(wheel, 8.25, { pitch: 8192 }) }, 'invalid_value'],
      ['a bend below -8192 inside the passage', { cc, wheel: at(wheel, 8.25, { pitch: -8193 }) }, 'invalid_value'],
    ]) {
      const res = await write(controls);
      assert.ok(res.status >= 400, label + ': ' + JSON.stringify(res.data));
      assert.equal(res.data.error?.code, code, label + ': ' + JSON.stringify(res.data));
      assert.equal((await get(studio.base, '/api/context?id=demo')).data.disk.revision, live.revision, label + ': nothing written');
      assert.equal(await journalLength(), journal, label + ': no journal entry');
    }

    const inside = await write({ cc: at(cc, 8.5, { value: 127 }), wheel: at(wheel, 8.25, { pitch: -8192 }) });
    assert.equal(inside.status, 200, 'changing a controller and a bend inside the passage is the bound edit: ' + JSON.stringify(inside.data));
    const after = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    assert.deepEqual(after.cc.map((c) => [c.beat, c.ch, c.track, c.control, c.value]), [[2, 0, 0, 1, 40], [8.5, 0, 0, 1, 127], [13, 0, 0, 11, 100]]);
    assert.deepEqual(after.wheel.map((w) => [w.beat, w.ch, w.track, w.pitch]), [[3, 0, 0, 1200], [8.25, 0, 0, -8192], [14, 0, 0, 4000]]);
    assert.equal(await journalLength(), journal + 1);
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a notes selection binds only the highlighted notes, even in a chord; a loop binds every note in its bars', async () => {
  const temp = await tempDir('paw-context-chord-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    const chord = [{ beat: 8, dur: 1, pitch: 58, vel: 90 }, { beat: 8, dur: 1, pitch: 62, vel: 80 }, { beat: 8, dur: 1, pitch: 65, vel: 70 }];
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: chord }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const loaded = (await get(studio.base, '/api/song?id=demo')).data.revision;
    const selected = [{ beat: 8, dur: 1, pitch: 58, vel: 90 }];
    let view = { version: 1, tab: { tab: 't1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: { track: 'keys', count: 1, selected }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, startBar: 2, endBar: 2.25 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const midi = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    const asPayload = (list) => list.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const write = (list, live) => post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: asPayload(list), ticks_per_beat: midi.ticks_per_beat, beforeNotes: 3, live });
    const journalLength = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries.length;
    const read = (await get(studio.base, '/api/context?id=demo')).data;
    const live = { tab: read.tab.tab, songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, notes: selected, revision: read.passage.revision };
    const before = { journal: await journalLength(), undo: await undoStates(root).catch(() => null) };

    for (const [label, list] of [
      ['an unselected chord note with the same start raised', midi.notes.map((n) => (n.pitch === 62 ? { ...n, pitch: 63 } : n))],
      ['an unselected chord note with the same start deleted', midi.notes.filter((n) => n.pitch !== 65)],
      ['an unselected chord note made quieter', midi.notes.map((n) => (n.pitch === 65 ? { ...n, velocity: 40 } : n))],
    ]) {
      const res = await write(list, live);
      assert.equal(res.status, 409, label + ': ' + JSON.stringify(res.data));
      assert.equal(res.data.error.code, 'live_payload_outside', label);
      assert.equal((await get(studio.base, '/api/context?id=demo')).data.disk.revision, live.revision, label + ': nothing written');
      assert.equal(await journalLength(), before.journal, label + ': no journal entry');
      assert.deepEqual(await undoStates(root).catch(() => null), before.undo, label + ': no Undo step');
    }
    const own = await write(midi.notes.map((n) => (n.pitch === 58 ? { ...n, pitch: 60 } : n)), live);
    assert.equal(own.status, 200, 'the highlighted note itself is the bound edit: ' + JSON.stringify(own.data));

    const after = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    const revision = (await get(studio.base, '/api/song?id=demo')).data.revision;
    view = { ...view, song: { id: 'demo', revision }, notes: null, loop: { enabled: true, startBeat: 8, endBeat: 12 }, track: { id: 'keys', chosenBy: 'you' },
      passage: { source: 'loop', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 12, startBar: 2, endBar: 3 } };
    const loopRead = (await get(studio.base, '/api/context?id=demo')).data;
    const loopLive = { tab: loopRead.tab.tab, songId: 'demo', track: 'keys', startBeat: 8, endBeat: 12, notes: [], revision: loopRead.passage.revision };
    const whole = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: asPayload(after.notes.map((n) => ({ ...n, velocity: 50 }))), ticks_per_beat: after.ticks_per_beat, beforeNotes: 3, live: loopLive });
    assert.equal(whole.status, 200, 'a loop binds every note that starts in its bars: ' + JSON.stringify(whole.data));
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a bound note and a passage edge are told apart by their ticks, not by beats rounded to 0.001', async () => {
  const temp = await tempDir('paw-context-ticks-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 90 }] }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    // 9600 ticks per beat: one tick is about 0.0001 beat. Two notes one tick apart, a note one tick before bar 4
    // and one on it, and two exact duplicates.
    const tick = 1 / 9600;
    const seed = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', ticks_per_beat: 9600, beforeNotes: 1, notes: [
      { beat: 4, dur: 1, pitch: 67, vel: 90 }, { beat: 4, dur: 1, pitch: 67, vel: 90 },
      { beat: 8, dur: 1, pitch: 60, vel: 90 }, { beat: 8 + tick, dur: 1, pitch: 60, vel: 90 },
      { beat: 12 - tick, dur: 0.5, pitch: 64, vel: 90 }, { beat: 12, dur: 0.5, pitch: 64, vel: 90 }] });
    assert.equal(seed.status, 200, JSON.stringify(seed.data));
    const midiNow = async () => (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    const asPayload = (list) => list.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const asSelected = (n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track });
    const revisionNow = async () => (await get(studio.base, '/api/song?id=demo&fresh=1')).data.revision;
    let view;
    board = await dashboard(studio.port);
    board.answer(() => view);
    const bindTo = async (passage, selected) => {
      view = { version: 1, tab: { tab: 't1', visible: true, focused: true }, song: { id: 'demo', revision: await revisionNow() }, playhead: { songBeat: 0 }, track: { id: 'keys', chosenBy: 'you' },
        notes: selected.length ? { track: 'keys', count: selected.length, selected } : null, loop: passage.source === 'loop' ? { enabled: true, startBeat: passage.startBeat, endBeat: passage.endBeat } : null,
        passage: { songId: 'demo', track: 'keys', startBar: passage.startBeat / 4, endBar: passage.endBeat / 4, beatsPerBar: 4, ...passage }, pending: { unsavedNotes: false }, ambiguity: [] };
      const read = (await get(studio.base, '/api/context?id=demo')).data;
      assert.ok(read.live, JSON.stringify(read.liveUnavailable));
      return read.live;
    };
    const write = (midi, list, live) => post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: asPayload(list), ticks_per_beat: midi.ticks_per_beat, beforeNotes: midi.notes.length, live });

    // The note one tick after beat 8 is highlighted: raising it is the bound edit; its twin on beat 8 stays.
    let midi = await midiNow();
    const late = midi.notes.find((n) => n.pitch === 60 && n.start_beat > 8);
    let live = await bindTo({ source: 'notes', startBeat: late.start_beat, endBeat: late.start_beat + late.dur_beat }, [asSelected(late)]);
    const own = await write(midi, midi.notes.map((n) => (n === late ? { ...n, pitch: 62 } : n)), live);
    assert.equal(own.status, 200, 'the highlighted note one tick after its twin is the bound note: ' + JSON.stringify(own.data));
    midi = await midiNow();
    assert.deepEqual(midi.notes.filter((n) => n.start_beat >= 8 && n.start_beat < 9).map((n) => [n.start_beat, n.pitch]).sort(), [[8, 60], [late.start_beat, 62]]);

    // A loop over bar 4 (beats 12 to 16) does not take the note one tick before it.
    live = await bindTo({ source: 'loop', startBeat: 12, endBeat: 16 }, []);
    const before = await revisionNow();
    const early = await write(midi, midi.notes.map((n) => (n.pitch === 64 && n.start_beat < 12 ? { ...n, velocity: 40 } : n)), live);
    assert.equal(early.status, 409, 'a note one tick before the loop is outside it: ' + JSON.stringify(early.data));
    assert.equal(early.data.error.code, 'live_payload_outside');
    assert.equal(await revisionNow(), before, 'nothing written');
    const inside = await write(midi, midi.notes.map((n) => (n.pitch === 64 && n.start_beat === 12 ? { ...n, velocity: 40 } : n)), live);
    assert.equal(inside.status, 200, 'the note on the loop start is inside it: ' + JSON.stringify(inside.data));

    // Exact duplicates: one highlighted copy binds one note, so one copy may change and the other stays.
    midi = await midiNow();
    const twin = midi.notes.filter((n) => n.pitch === 67);
    assert.equal(twin.length, 2);
    live = await bindTo({ source: 'notes', startBeat: 4, endBeat: 5 }, [asSelected(twin[0])]);
    const both = await write(midi, midi.notes.map((n) => (n.pitch === 67 ? { ...n, pitch: 69 } : n)), live);
    assert.equal(both.status, 409, 'raising both duplicates changes a note that is not bound: ' + JSON.stringify(both.data));
    const one = await write(midi, midi.notes.map((n) => (n === twin[1] ? { ...n, pitch: 69 } : n)), live);
    assert.equal(one.status, 200, 'raising one copy is the bound edit: ' + JSON.stringify(one.data));
    assert.deepEqual((await midiNow()).notes.filter((n) => n.start_beat === 4).map((n) => n.pitch).sort(), [67, 69]);
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a highlighted note is told apart from an identical note on another MIDI channel', async () => {
  const temp = await tempDir('paw-context-channel-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    const twins = [{ beat: 8, dur: 1, pitch: 70, vel: 90, ch: 0, track: 0 }, { beat: 8, dur: 1, pitch: 70, vel: 90, ch: 1, track: 0 }];
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: twins }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const midi = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    assert.deepEqual(midi.notes.map((n) => n.channel).sort(), [0, 1], 'the song has the same note on channels 0 and 1');
    const loaded = (await get(studio.base, '/api/song?id=demo')).data.revision;
    const selected = [{ beat: 8, dur: 1, pitch: 70, vel: 90, ch: 1, track: 0 }];
    const view = { version: 1, tab: { tab: 't1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: { track: 'keys', count: 1, selected }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, startBar: 2, endBar: 2.25 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const read = (await get(studio.base, '/api/context?id=demo')).data;
    const live = { tab: read.tab.tab, songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, notes: selected, revision: read.passage.revision };
    const asPayload = (list) => list.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const write = (list) => post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: asPayload(list), ticks_per_beat: midi.ticks_per_beat, beforeNotes: 2, live });
    const other = await write(midi.notes.map((n) => (n.channel === 0 ? { ...n, pitch: 72 } : n)));
    assert.equal(other.status, 409, 'the unhighlighted channel-0 twin is not the bound note: ' + JSON.stringify(other.data));
    assert.equal(other.data.error.code, 'live_payload_outside');
    const own = await write(midi.notes.map((n) => (n.channel === 1 ? { ...n, pitch: 72 } : n)));
    assert.equal(own.status, 200, 'the highlighted channel-1 note is: ' + JSON.stringify(own.data));
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('reloading the song starts the view afresh, even when the disk is back at a revision the tab had loaded before', async () => {
  const temp = await tempDir('paw-context-reload-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: [{ beat: 8, dur: 1, pitch: 58, vel: 90 }] }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    assert.equal((await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -3 })).status, 200);
    const first = (await get(studio.base, '/api/song?id=demo&fresh=1')).data.revision;
    const view = { version: 1, tab: { tab: 't1', load: 'l1', visible: true, focused: true }, song: { id: 'demo', revision: first }, playhead: { songBeat: 0 },
      notes: null, passage: { source: 'loop', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 12, startBar: 2, endBar: 3 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const own = await board.call('POST', '/api/track/update', { id: 'demo', track: 'keys', gain_db: -5 }, { 'x-pawmusic-tab': 't1', 'x-pawmusic-load': 'l1', 'x-pawmusic-view': first });
    assert.ok(!own.error, JSON.stringify(own));
    assert.deepEqual((await get(studio.base, '/api/context?id=demo')).data.ambiguity, []);

    const revert = await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -3 });
    assert.equal(revert.status, 200);
    let read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.equal(read.disk.revision, first, 'the agent put the song back exactly where the tab first loaded it');
    assert.ok(read.ambiguity.includes('view-behind-disk'), 'before reloading, the view still shows the musician\'s own edit: ' + JSON.stringify(read.ambiguity));

    view.tab.load = 'l2';
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.deepEqual(read.ambiguity, [], 'the reloaded view shows what is on disk: ' + JSON.stringify(read.ambiguity));
    assert.equal(read.passage.revision, first);
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('the context read hands out a ready binding; a malformed or misplaced binding is the caller\'s mistake and never runs unbound', async () => {
  const temp = await tempDir('paw-context-binding-');
  const root = join(temp, 'song');
  let studio;
  let board;
  let mcp;
  try {
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: [{ beat: 8, dur: 1, pitch: 58, vel: 90 }, { beat: 12, dur: 1, pitch: 60, vel: 90 }] }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const closed = (await get(studio.base, '/api/context?id=demo')).data;
    assert.equal(closed.live, null);
    assert.deepEqual(closed.liveUnavailable, ['studio-not-open']);

    const loaded = (await get(studio.base, '/api/song?id=demo')).data.revision;
    const selected = [{ beat: 8, dur: 1, pitch: 58, vel: 90, ch: 0, track: 0 }];
    let view = { version: 1, tab: { tab: 't1', load: 'l1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: { track: 'keys', count: 1, selected }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, startBar: 2, endBar: 2.25 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.deepEqual(read.live, { tab: 't1', songId: 'demo', track: 'keys', source: 'notes', startBeat: 8, endBeat: 9, startBar: 2, endBar: 2.25, notes: selected, revision: loaded });
    assert.deepEqual(read.liveUnavailable, []);

    const midi = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
    const notes = midi.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.start_beat === 12 ? 99 : n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const base = { id: 'demo', track: 'keys', notes, cc: midi.cc, wheel: midi.wheel, ticks_per_beat: midi.ticks_per_beat, beforeNotes: 2 };
    const { tab: _t, notes: _n, ...partial } = read.live;
    mcp = startMcp({ mcpData: studio.dataDir });
    await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'binding-test', version: '1' } });
    const tool = async (name, args) => {
      const r = (await mcp.request('tools/call', { name, arguments: args })).result;
      return { status: r.isError ? 400 : 200, data: { error: r.structuredContent?.error } };
    };
    for (const [label, send, code] of [
      ['the passage without tab or notes', () => post(studio.base, '/api/midi', { ...base, live: partial }), 'live_binding_invalid'],
      ['a binding for another track', () => post(studio.base, '/api/midi', { ...base, track: 'bass', live: read.live }), 'live_binding_invalid'],
      ['a null binding', () => post(studio.base, '/api/midi', { ...base, live: null }), 'live_binding_invalid'],
      ['binding fields spread into the request', () => post(studio.base, '/api/midi', { ...base, ...read.live, notes }), 'live_binding_misplaced'],
      ['the binding under another name', () => post(studio.base, '/api/midi', { ...base, binding: read.live }), 'live_binding_misplaced'],
      ['a command with the binding under another name', () => post(studio.base, '/api/command', { operation: 'daw.render', id: 'demo', fields: {}, selection: read.live }), 'live_binding_misplaced'],
      ['MCP: the binding beside args', () => tool('studio_action', { action: 'midi', args: base, live: read.live }), 'live_binding_misplaced'],
      ['MCP: the binding on the whole-track tool', () => tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes.map(({ track, ...n }) => n), live: read.live }), 'live_unsupported'],
      ['MCP: a malformed binding keeps its code', () => tool('studio_action', { action: 'midi', args: { ...base, live: partial } }), 'live_binding_invalid'],
      ['MCP: a binding on an action that cannot be bound', () => tool('studio_action', { action: 'midi.ops', args: { id: 'demo', track: 'keys', op: 'transpose', args: { semitones: 12 }, live: read.live } }), 'live_unsupported'],
      ['MCP: binding fields spread into an action that cannot be bound', () => tool('studio_action', { action: 'midi.ops', args: { id: 'demo', track: 'keys', op: 'transpose', args: { semitones: 12 }, startBar: 2, endBar: 3 } }), 'live_unsupported'],
      ['MCP: a binding under another name on an action that cannot be bound', () => tool('studio_action', { action: 'midi.ops', args: { id: 'demo', track: 'keys', op: 'transpose', args: { semitones: 12 }, selection: read.live } }), 'live_unsupported'],
    ]) {
      const res = await send();
      assert.equal(res.status, 400, label + ': ' + JSON.stringify(res.data));
      assert.equal(res.data.error?.code, code, label + ': ' + JSON.stringify(res.data));
      assert.doesNotMatch(res.data.error.message, /musician changed/, label);
      assert.equal((await get(studio.base, '/api/song?id=demo&fresh=1')).data.revision, loaded, label + ': nothing written');
    }

    view = { ...view, notes: { ...view.notes, selected: [{ beat: 12, dur: 1, pitch: 60, vel: 90, ch: 0, track: 0 }] }, passage: { ...view.passage, startBeat: 12, endBeat: 13, startBar: 3, endBar: 3.25 } };
    const moved = await post(studio.base, '/api/midi', { ...base, live: read.live });
    assert.equal(moved.status, 409);
    assert.equal(moved.data.error.code, 'live_selection_changed', 'a well-formed binding the musician has since moved away from');
    view = { ...view, ambiguity: ['another-studio-tab'] };
    const ambiguous = (await get(studio.base, '/api/context?id=demo')).data;
    assert.equal(ambiguous.live, null, 'no binding while the selection is ambiguous');
    assert.deepEqual(ambiguous.liveUnavailable, ['another-studio-tab']);

    const explicit = await post(studio.base, '/api/midi', base);
    assert.equal(explicit.status, 200, 'an explicit edit without a binding is unchanged: ' + JSON.stringify(explicit.data));
  } finally {
    mcp?.close?.();
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a selection binding sent to a Studio route that cannot take one is refused, never ignored', async () => {
  const temp = await tempDir('paw-context-unbindable-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: [{ beat: 8, dur: 1, pitch: 58, vel: 90 }, { beat: 12, dur: 1, pitch: 60, vel: 90 }] }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const loaded = (await get(studio.base, '/api/song?id=demo')).data.revision;
    const selected = [{ beat: 8, dur: 1, pitch: 58, vel: 90, ch: 0, track: 0 }];
    board = await dashboard(studio.port);
    board.answer(() => ({ version: 1, tab: { tab: 't1', load: 'l1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: { track: 'keys', count: 1, selected }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9, startBar: 2, endBar: 2.25 }, pending: { unsavedNotes: false }, ambiguity: [] }));
    const live = (await get(studio.base, '/api/context?id=demo')).data.live;
    assert.ok(live, 'a usable selection');
    const snapshot = async () => ({ revision: (await get(studio.base, '/api/song?id=demo&fresh=1')).data.revision, undo: await undoStates(root).catch(() => null), journal: (await get(studio.base, '/api/journal?id=demo')).data.entries.length });
    const before = await snapshot();
    const ops = { id: 'demo', track: 'keys', op: 'transpose', args: { semitones: 2 } };
    for (const [label, path, body] of [
      ['midi ops with the binding', '/api/midi/ops', { ...ops, live }],
      ['midi ops with the range spread in', '/api/midi/ops', { ...ops, startBeat: live.startBeat, endBeat: live.endBeat, startBar: live.startBar, endBar: live.endBar }],
      ['midi ops with a null binding', '/api/midi/ops', { ...ops, live: null }],
      ['midi ops with the binding under another name', '/api/midi/ops', { ...ops, selection: live }],
      ['ABC with the binding', '/api/abc', { id: 'demo', track: 'keys', abc: 'X:1\nL:1/4\nK:C\nc d e f|', live }],
      ['a track update with the binding', '/api/track/update', { id: 'demo', track: 'keys', gain_db: -4, live }],
      ['a loop change with the binding under another name', '/api/song/loop', { id: 'demo', loop: { enabled: true, start_bar: 1, end_bar: 2 }, selection: live }],
      ['automation with the binding', '/api/track/automation', { id: 'demo', track: 'keys', automation: { gain_db: [[0, -3]] }, live }],
      ['undo with the binding', '/api/undo', { id: 'demo', live }],
    ]) {
      const res = await post(studio.base, path, body);
      assert.equal(res.status, 400, label + ': ' + JSON.stringify(res.data));
      assert.equal(res.data.error?.code, 'live_unsupported', label + ': ' + JSON.stringify(res.data));
      assert.deepEqual(await snapshot(), before, label + ': nothing written, no journal entry, no Undo step');
    }

    const unbound = await post(studio.base, '/api/midi/ops', ops);
    assert.equal(unbound.status, 200, 'an explicit unbound op still runs: ' + JSON.stringify(unbound.data));
    const gain = await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -4 });
    assert.equal(gain.status, 200, 'an explicit unbound update still runs: ' + JSON.stringify(gain.data));
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('an engine command bound to the live selection must target exactly that track, those bars and its own take', async () => {
  const temp = await tempDir('paw-context-command-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: [{ beat: 8, dur: 1, pitch: 58, vel: 90 }] }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const loaded = (await get(studio.base, '/api/song?id=demo')).data.revision;
    let view = { version: 1, tab: { tab: 't1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: null, passage: { source: 'loop', songId: 'demo', track: 'keys', startBeat: 7, endBeat: 10.5, startBar: 1.75, endBar: 2.625 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const read = (await get(studio.base, '/api/context?id=demo')).data;
    const live = { tab: read.tab.tab, songId: 'demo', track: 'keys', startBeat: 7, endBeat: 10.5, startBar: 1.75, endBar: 2.625, notes: [], revision: read.passage.revision };
    const command = (fields, extra = {}) => post(studio.base, '/api/command', { id: 'demo', operation: 'takes.propose', fields, live, ...extra });
    const journalLength = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries.length;
    const journal = await journalLength();

    const unbound = await post(studio.base, '/api/command', { id: 'demo', operation: 'takes.propose', fields: { track: 'keys', 'start-bar': 1.75, 'end-bar': 2.625 } });
    assert.ok(!String(unbound.data.error?.code).startsWith('live_'), 'without a binding the command route behaves as before: ' + JSON.stringify(unbound.data));

    for (const [label, fields, code] of [
      ['another track', { track: 'bass', 'start-bar': 1.75, 'end-bar': 2.625 }, 'live_target_mismatch'],
      ['rounded start', { track: 'keys', 'start-bar': 2, 'end-bar': 2.625 }, 'live_target_mismatch'],
      ['one-based bars', { track: 'keys', 'start-bar': 2.75, 'end-bar': 3.625 }, 'live_target_mismatch'],
      ['a take this selection did not make', { take: 'rt-0123456789', variant: 'B' }, 'live_take_unbound'],
      ['no target at all', { style: 'sparse' }, 'live_unsupported'],
    ]) {
      const res = await command(fields);
      assert.equal(res.data.error?.code, code, label + ': ' + JSON.stringify(res.data));
      assert.equal(await journalLength(), journal, label + ': no journal entry');
    }
    const exact = await command({ track: 'keys', 'start-bar': '1.75', 'end-bar': '2.625' });
    assert.ok(!String(exact.data.error?.code).startsWith('live_') && exact.data.error?.code !== 'stale_context', 'the exact bars pass the binding: ' + JSON.stringify(exact.data));

    view = { ...view, passage: { ...view.passage, startBeat: 8, startBar: 2 } };
    let res = await command({ track: 'keys', 'start-bar': 1.75, 'end-bar': 2.625 });
    assert.equal(res.data.error?.code, 'live_selection_changed', 'the loop moved after the read: ' + JSON.stringify(res.data));
    view = { ...view, passage: { ...view.passage, startBeat: 7, startBar: 1.75 } };

    const edit = await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -6 });
    assert.equal(edit.status, 200);
    res = await command({ track: 'keys', 'start-bar': 1.75, 'end-bar': 2.625 });
    assert.equal(res.data.error?.code, 'stale_context', 'the view still shows the loop, but the song on disk moved on: ' + JSON.stringify(res.data));
    assert.equal(await journalLength(), journal + 1, 'only the gain edit is journaled');
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test("the open view stays current through the musician's own edits in Studio, and only through those", async () => {
  const temp = await tempDir('paw-context-own-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: [{ beat: 8, dur: 1, pitch: 58, vel: 90 }] }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const loaded = (await get(studio.base, '/api/song?id=demo')).data.revision;
    const view = { version: 1, tab: { tab: 't1', load: 'l1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: null, passage: { source: 'loop', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 12, startBar: 2, endBar: 3 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    // Studio sends its tab, the load of the song its view shows and the revision that load had with every edit it makes.
    const mine = (path, body, tab = view.tab.tab) => board.call('POST', path, body, { 'x-pawmusic-tab': tab, 'x-pawmusic-load': view.tab.load, 'x-pawmusic-view': view.song.revision });

    const own = await mine('/api/song/set', { id: 'demo', loop: { enabled: true, start_bar: 2, end_bar: 3 } });
    assert.ok(!own.error, JSON.stringify(own));
    const gain = await mine('/api/track/update', { id: 'demo', track: 'keys', gain_db: -5 });
    assert.ok(!gain.error, JSON.stringify(gain));
    let read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.notEqual(read.disk.revision, loaded, 'the musician\'s edits changed the song');
    assert.deepEqual(read.ambiguity, [], 'edits made in the open Studio do not leave its view flagged as behind the disk');
    assert.equal(read.passage.revision, read.disk.revision);

    const moved = await mine('/api/song/set', { id: 'demo', loop: { enabled: true, start_bar: 2, end_bar: 4 } });
    assert.ok(!moved.error, JSON.stringify(moved));
    const away = (await get(studio.base, '/api/context?id=demo')).data;
    assert.deepEqual(away.ambiguity, []);
    view.song.revision = away.disk.revision;
    view.tab.load = 'l2';
    const back = await mine('/api/song/set', { id: 'demo', loop: { enabled: true, start_bar: 2, end_bar: 3 } });
    assert.ok(!back.error, JSON.stringify(back));
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.equal(read.disk.revision, read.passage.revision, 'a view reloaded mid-way follows only the edits made after it loaded');
    assert.deepEqual(read.ambiguity, [], 'moving the loop away and back leaves the reloaded view current: ' + JSON.stringify(read.ambiguity));

    view.otherTabs = [{ songId: 'other', visible: false, focused: false }];
    const withHidden = await mine('/api/track/update', { id: 'demo', track: 'keys', gain_db: -6 });
    assert.ok(!withHidden.error, JSON.stringify(withHidden));
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.deepEqual(read.ambiguity, [], 'a hidden second tab does not stop the open tab\'s own edits from counting: ' + JSON.stringify(read.ambiguity));
    const fromOther = await mine('/api/track/update', { id: 'demo', track: 'keys', gain_db: -4 }, 't2');
    assert.ok(!fromOther.error, JSON.stringify(fromOther));
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.ok(read.ambiguity.includes('view-behind-disk'), 'an edit from the other tab is not this view\'s own: ' + JSON.stringify(read.ambiguity));

    delete view.otherTabs;
    view.song.revision = read.disk.revision;
    view.tab.load = 'l3';
    for (let i = 0; i < 260; i++) {
      const edit = await mine('/api/track/update', { id: 'demo', track: 'keys', gain_db: -20 + i * 0.05 });
      assert.ok(!edit.error, JSON.stringify(edit));
    }
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.deepEqual(read.ambiguity, [], 'a long session of the tab\'s own edits without a reload stays current: ' + JSON.stringify(read.ambiguity));

    const sections = await mine('/api/song/sections', { id: 'demo', sections: [{ id: 'a', name: 'A', start_bar: 0, end_bar: 2, color: '#6b8cff' }] });
    assert.ok(!sections.error, JSON.stringify(sections));
    const lane = await mine('/api/track/automation', { id: 'demo', track: 'keys', automation: { gain_db: [[0, -6], [4, -9]] } });
    assert.ok(!lane.error, JSON.stringify(lane));
    assert.equal((await get(studio.base, '/api/song/sections?id=demo&fresh=1')).data.revision, undefined, 'a sections read stays the plain read');
    assert.equal((await get(studio.base, '/api/track/automation?id=demo&track=keys&fresh=1')).data.revision, undefined, 'an automation read stays the plain read');
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.deepEqual(read.ambiguity, [], 'the tab\'s own section and automation writes keep its view current: ' + JSON.stringify(read.ambiguity));

    const agentEdit = await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -7 });
    assert.equal(agentEdit.status, 200);
    read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.ok(read.ambiguity.includes('view-behind-disk'), 'an agent\'s edit is not the view\'s own: ' + JSON.stringify(read.ambiguity));
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a Studio review choice that writes keeps its open view current without a reload', async () => {
  const temp = await tempDir('paw-context-choice-');
  const root = join(temp, 'song');
  let studio;
  let board;
  try {
    const selected = [{ beat: 8, dur: 1, pitch: 58, vel: 90 }];
    await makeSong({ python: findPython(), root, bars: 4, tracks: [{ id: 'keys', notes: selected }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    const loaded = (await get(studio.base, '/api/song?id=demo')).data.revision;
    const before = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data;
    const view = { version: 1, tab: { tab: 't1', load: 'l1', visible: true, focused: true }, song: { id: 'demo', revision: loaded }, playhead: { songBeat: 0 },
      notes: { track: 'keys', count: 1, selected }, passage: { source: 'notes', songId: 'demo', track: 'keys', startBeat: 8, endBeat: 9 }, pending: { unsavedNotes: false }, ambiguity: [] };
    board = await dashboard(studio.port);
    board.answer(() => view);
    const mineHook = (path, body) => board.call('POST', path, body, { 'x-pawmusic-tab': view.tab.tab, 'x-pawmusic-load': view.tab.load, 'x-pawmusic-view': view.song.revision });

    const notes = before.to_json.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
    const draft = notes.map((n) => (n.beat === 8 ? { ...n, pitch: 60 } : n));
    const theirs = notes.map((n) => (n.beat === 8 ? { ...n, pitch: 70 } : n));
    const saved = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: theirs, cc: before.to_json.cc, wheel: before.to_json.wheel, ticks_per_beat: before.to_json.ticks_per_beat, beforeNotes: notes.length });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.written, true);
    const reviewed = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data;
    view.song.revision = (await get(studio.base, '/api/song?id=demo')).data.revision;
    view.tab.load = 'l2';
    const pick = await mineHook('/api/midi', {
      id: 'demo', track: 'keys', notes: draft, base: before.file_sha, expect_file_sha: reviewed.file_sha, choice: 'mine',
      cc: reviewed.to_json.cc, wheel: reviewed.to_json.wheel, ticks_per_beat: reviewed.to_json.ticks_per_beat, beforeNotes: reviewed.inspect.note_count,
    });
    assert.ok(!pick.error, JSON.stringify(pick));
    assert.equal(pick.written, true, 'Keep mine wrote the musician\'s choice as a new revision');
    view.notes = { track: 'keys', count: 1, selected: [{ beat: 8, dur: 1, pitch: 60, vel: 90 }] };
    const read = (await get(studio.base, '/api/context?id=demo')).data;
    assert.notEqual(read.disk.revision, loaded);
    assert.deepEqual(read.ambiguity, [], 'the tab that made the choice stays current without reloading');
    assert.equal(read.passage.revision, read.disk.revision);
    assert.equal(read.live?.track, 'keys');
    assert.equal(read.live?.revision, read.disk.revision);

    view.tab.tab = 't2';
    const otherTab = (await get(studio.base, '/api/context?id=demo')).data;
    assert.ok(otherTab.ambiguity.includes('view-behind-disk'), 'another tab showing the old load is still behind disk');
    view.tab.tab = 't1';

    const later = theirs.map((n) => (n.beat === 8 ? { ...n, pitch: 72 } : n));
    const agent = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: later, cc: reviewed.to_json.cc, wheel: reviewed.to_json.wheel, ticks_per_beat: reviewed.to_json.ticks_per_beat, beforeNotes: reviewed.inspect.note_count });
    assert.equal(agent.status, 200, JSON.stringify(agent.data));
    const behind = (await get(studio.base, '/api/context?id=demo')).data;
    assert.ok(behind.ambiguity.includes('view-behind-disk'), 'an agent edit after the choice leaves the open view behind disk until it reloads');
  } finally {
    await board?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('Compare and versions keep their own passage and context arguments; the binding guard refuses only names the route does not take', async () => {
  const temp = await tempDir('paw-context-ownargs-');
  const root = join(temp, 'song');
  let studio;
  let mcp;
  try {
    await makeSong({ python: findPython(), root, bars: 2, tracks: [{ id: 'keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 100 }, { beat: 4, dur: 1, pitch: 62, vel: 100 }] }] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });

    const assigned = await post(studio.base, '/api/compare', { id: 'demo', local: true, action: 'assign', slot: 'A', ref: 'current', context: 'mix' });
    assert.equal(assigned.status, 200, 'compare assign with its pane context: ' + JSON.stringify(assigned.data));
    const settings = await post(studio.base, '/api/compare', { id: 'demo', local: true, action: 'settings', replay: true, passage: [1, 2] });
    assert.equal(settings.status, 200, 'compare settings with its replay passage: ' + JSON.stringify(settings.data));
    const saved = (await get(studio.base, '/api/compare?id=demo')).data;
    assert.deepEqual(saved.panes.A, { ref: 'current', tracks: null, context: 'mix' }, 'the pane context is compared and stored, not ignored');
    assert.equal(saved.replay, true);
    assert.deepEqual(saved.passage, [1, 2], 'the replay passage is compared and stored, not ignored');
    const pane = await post(studio.base, '/api/versions/prepare', { id: 'demo', ref: 'current', tracks: ['keys'], context: 'solo' });
    assert.equal(pane.status, 200, 'versions prepare with its pane context: ' + JSON.stringify(pane.data));
    assert.deepEqual(pane.data.scope, { kind: 'working', ref: 'current', tracks: ['keys'], context: 'solo' }, 'the prepared pane uses the context asked for');

    const strayCompare = await post(studio.base, '/api/compare', { id: 'demo', local: true, action: 'settings', startBar: 1, endBar: 2 });
    assert.equal(strayCompare.status, 400, 'a binding name compare does not take: ' + JSON.stringify(strayCompare.data));
    assert.equal(strayCompare.data.error?.code, 'live_unsupported');
    const strayPrepare = await post(studio.base, '/api/versions/prepare', { id: 'demo', ref: 'current', context: 'solo', passage: [1, 2] });
    assert.equal(strayPrepare.status, 400, 'a binding name versions prepare does not take: ' + JSON.stringify(strayPrepare.data));
    assert.equal(strayPrepare.data.error?.code, 'live_unsupported');
    const livePrepare = await post(studio.base, '/api/versions/prepare', { id: 'demo', ref: 'current', context: 'solo', live: { tab: 't1' } });
    assert.equal(livePrepare.status, 400, 'live on versions prepare: ' + JSON.stringify(livePrepare.data));
    assert.equal(livePrepare.data.error?.code, 'live_unsupported');

    mcp = startMcp({ mcpData: studio.dataDir });
    await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ownargs-test', version: '1' } });
    const tool = async (name, args) => {
      const r = (await mcp.request('tools/call', { name, arguments: args })).result;
      return { status: r.isError ? 400 : 200, data: r.structuredContent ?? {} };
    };
    const viaMcp = await tool('studio_action', { action: 'compare', args: { id: 'demo', local: true, action: 'assign', slot: 'B', ref: 'current', context: 'solo' } });
    assert.equal(viaMcp.status, 200, 'MCP compare assign with its pane context: ' + JSON.stringify(viaMcp.data));
    const mcpPane = await tool('studio_action', { action: 'versions.prepare', args: { id: 'demo', ref: 'current', tracks: ['keys'], context: 'solo' } });
    assert.equal(mcpPane.status, 200, 'MCP versions prepare with its pane context: ' + JSON.stringify(mcpPane.data));
    const mcpStray = await tool('studio_action', { action: 'compare', args: { id: 'demo', local: true, action: 'settings', startBar: 1, endBar: 2 } });
    assert.equal(mcpStray.status, 400, 'MCP compare with a binding name it does not take: ' + JSON.stringify(mcpStray.data));
    assert.equal(mcpStray.data.error?.code, 'live_unsupported');
    const mcpLive = await tool('studio_action', { action: 'versions.prepare', args: { id: 'demo', ref: 'current', context: 'solo', live: { tab: 't1' } } });
    assert.equal(mcpLive.status, 400, 'MCP versions prepare with live: ' + JSON.stringify(mcpLive.data));
    assert.equal(mcpLive.data.error?.code, 'live_unsupported');
  } finally {
    mcp?.close?.();
    await studio?.close();
    await cleanup(temp);
  }
});
