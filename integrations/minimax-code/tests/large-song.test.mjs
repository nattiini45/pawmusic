// A song whose plug-ins keep large saved sounds opens, and an answer too large to send fails alone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, get, makeSong, pluginRoot, repoRoot, startStudio, tempDir } from './_harness.mjs';

const python = findPython();

test('a song with large saved plug-in sounds opens, and its status does not repeat them', async () => {
  const temp = await tempDir('paw-large-');
  let studio;
  try {
    const tracks = [1, 2, 3, 4].map((n) => ({ id: 'part' + n, notes: [{ start_beat: 0, dur_beat: 1, pitch: 60, velocity: 90 }] }));
    const root = await makeSong({ python, root: join(temp, 'song'), tracks });
    const file = join(root, 'song.json');
    const song = JSON.parse(await readFile(file, 'utf8'));
    for (const track of Object.values(song.tracks)) track.engine.state = 'A'.repeat(1_100_000);
    await writeFile(file, JSON.stringify(song));
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    for (let again = 0; again < 2; again += 1) {
      const opened = await get(studio.base, '/api/song?id=demo&fresh=1');
      assert.equal(opened.status, 200, JSON.stringify(opened.data).slice(0, 300));
      assert.equal(opened.data.song.tracks.part1.engine.state.length, 1_100_000);
      assert.deepEqual(Object.values(opened.data.status.tracks).map((track) => 'state' in track.engine), [false, false, false, false]);
      assert.equal(opened.data.status.tracks.part1.engine.name, 'pluck');
    }
    const songs = await get(studio.base, '/api/songs?fresh=1');
    assert.equal(songs.status, 200);
    assert.ok(JSON.stringify(songs.data).length < 100_000);
  } finally {
    await studio?.close();
    await cleanup(temp);
  }
});

test('an answer too large to send is an error for its own request', () => {
  const script = [
    'import io, json, sys',
    'sys.path[:0] = [sys.argv[1]]',
    'import pawmusic_helper as helper',
    'helper.ANSWER_LIMIT = 1000',
    'helper.PROTOCOL_OUT = io.StringIO()',
    'helper._answer({"id": 7, "ok": True, "data": "x" * 2000})',
    'helper._answer({"id": 8, "ok": True, "data": "small"})',
    'print(helper.PROTOCOL_OUT.getvalue(), file=sys.stderr)',
  ].join('\n');
  const run = spawnSync(python, ['-B', '-c', script, join(pluginRoot, 'miniapp/node')], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const [large, small] = run.stderr.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual([large.id, large.ok, large.error.code], [7, false, 'answer_too_large']);
  assert.deepEqual(small, { id: 8, ok: true, data: 'small' });
});
