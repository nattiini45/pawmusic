// A connected agent edits the song through its own MCP server process, not through Studio's routes.
// Once the edit's journal row is readable (the signal the open Studio page reloads on), every Studio
// read must show the edit: never a copy Studio cached before it.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, get, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const notes = (pitch, count) => Array.from({ length: count }, (_, i) => ({ beat: i, dur: 0.5, pitch, vel: 90, ch: 0 }));

test('Studio reads show a direct agent edit as soon as its journal row is readable', async () => {
  const temp = await tempDir('paw-agent-reads-');
  const root = join(temp, 'song');
  const python = findPython();
  let studio, mcp;
  try {
    await makeSong({ python, root, bars: 8, tracks: [
      { id: 'keys', notes: notes(60, 4), engine: { type: 'synth', name: 'pluck', preset: null, params: {} } },
      { id: 'pad', notes: notes(65, 4), engine: { type: 'synth', name: 'pad', preset: null, params: {} } },
    ] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    mcp = startMcp({ mcpData: studio.dataDir });
    const tool = async (name, args) => {
      const reply = await mcp.request('tools/call', { name, arguments: args });
      assert.equal(reply.result.isError, false, name + ': ' + reply.result.content[0].text);
      return JSON.parse(reply.result.content[0].text);
    };
    const read = async (path) => {
      const res = await get(studio.base, path);
      assert.equal(res.status, 200, path + ': ' + JSON.stringify(res.data));
      return res.data;
    };
    const disk = async () => JSON.parse(await readFile(join(root, 'song.json'), 'utf8'));
    const lane = (track) => read('/api/track/automation?id=demo&track=' + track).then((data) => data.automation.gain_db ?? null);
    const songLane = (track) => read('/api/song?id=demo').then((data) => data.song.tracks[track].automation?.gain_db ?? null);
    const lastRow = async () => (await read('/api/journal?id=demo')).entries.at(-1);
    // The open page has read everything once, so Studio holds each answer for its time-to-live.
    const warm = async () => {
      for (const path of ['/api/song?id=demo', '/api/song/sections?id=demo', '/api/midi?id=demo&track=keys',
        '/api/track/automation?id=demo&track=pad', '/api/track/automation?id=demo&track=keys']) await read(path);
    };

    const first = [[2, -12], [5, -15]];
    await warm();
    await tool('studio_set_automation', { songId: 'demo', track: 'pad', automation: { gain_db: first } });
    assert.equal((await lastRow()).kind, 'track_automation');
    assert.deepEqual((await disk()).tracks.pad.automation.gain_db, first);
    assert.deepEqual(await lane('pad'), first, 'the automation route served the lane from before the edit');
    assert.deepEqual(await songLane('pad'), first, 'the song route served the lane from before the edit');
    assert.equal(await lane('keys'), null, 'the other track stays as it was');

    const second = [[2, -6], [3, -18], [5, -2]];
    await warm();
    await tool('studio_set_automation', { songId: 'demo', track: 'pad', automation: { gain_db: second } });
    assert.deepEqual(await lane('pad'), second, 'a repeated edit shows too');
    assert.deepEqual(await songLane('pad'), second);

    await warm();
    await tool('studio_undo', { songId: 'demo' });
    assert.deepEqual((await disk()).tracks.pad.automation.gain_db, first);
    assert.deepEqual(await lane('pad'), first, 'Undo shows the lane it restored');
    assert.deepEqual(await songLane('pad'), first);

    // Other direct tools take the same path past Studio.
    await warm();
    await tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes(62, 7) });
    assert.equal((await read('/api/midi?id=demo&track=keys')).inspect.note_count, 7, 'a direct MIDI write shows in the roll');

    await warm();
    await tool('studio_set_master', { songId: 'demo', master: { gain_db: -3 } });
    assert.equal((await read('/api/song?id=demo')).song.master.gain_db, -3, 'a direct master edit shows in the song');

    await warm();
    const sections = [{ id: 'verse', name: 'Verse', start_bar: 0, end_bar: 4 }];
    await tool('studio_sections', { songId: 'demo', sections });
    assert.deepEqual((await read('/api/song/sections?id=demo')).sections.map((s) => s.id), ['verse'], 'direct sections show');
  } finally {
    await mcp?.close?.();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a song read racing the song list still shows a direct agent edit', async () => {
  const temp = await tempDir('paw-agent-race-');
  const python = findPython();
  let studio, mcp;
  try {
    const songs = [];
    for (const id of ['one', 'two', 'three']) {
      const root = join(temp, id);
      await makeSong({ python, root, bars: 4, tracks: [{ id: 'pad', notes: notes(65, 2), engine: { type: 'synth', name: 'pad', preset: null, params: {} } }] });
      songs.push({ id, dir: root });
    }
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs, python });
    mcp = startMcp({ mcpData: studio.dataDir });
    for (let round = 1; round <= 12; round += 1) {
      await get(studio.base, '/api/songs');
      await get(studio.base, '/api/track/automation?id=one&track=pad');
      const points = [[1, -round], [3, -2 * round]];
      const reply = await mcp.request('tools/call', { name: 'studio_set_automation', arguments: { songId: 'one', track: 'pad', automation: { gain_db: points } } });
      assert.equal(reply.result.isError, false, reply.result.content[0].text);
      const [, lane] = await Promise.all([get(studio.base, '/api/songs'), get(studio.base, '/api/track/automation?id=one&track=pad')]);
      assert.deepEqual(lane.data.automation.gain_db, points, 'round ' + round + ': the lane read raced the song list and got the copy from before the edit');
    }
  } finally {
    await mcp?.close?.();
    await studio?.close();
    await cleanup(temp);
  }
});
