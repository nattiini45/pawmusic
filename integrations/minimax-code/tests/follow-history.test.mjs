// Follow's history is a person's history: opening, reopening and following a song removes none of it.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { followRecorder, readState } from '../miniapp/node/follow.mjs';
import { tempDir } from './_harness.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');

// A song with `count` entries in its history, each with the state after it, all made yesterday.
async function longHistory(count) {
  const dir = await tempDir('follow-history');
  const follow = join(dir, '.pawmusic', 'follow');
  await mkdir(join(follow, 'blobs'), { recursive: true });
  await mkdir(join(follow, 'states'), { recursive: true });
  const then = new Date(Date.now() - 24 * 3600 * 1000);
  const keep = async (path, data) => {
    await writeFile(path, data);
    await utimes(path, then, then);
  };
  const states = [];
  const lines = [];
  for (let index = 0; index <= count; index += 1) {
    const song = JSON.stringify({ name: 'Made Up Tune', bpm: 100 + index, tracks: {} });
    const manifest = JSON.stringify({ song: sha(song), midi: {} });
    states.push(sha(manifest).slice(0, 32));
    await keep(join(follow, 'blobs', sha(song)), song);
    await keep(join(follow, 'states', states[index] + '.json'), manifest);
    if (index) lines.push(JSON.stringify({ kind: 'journal', phase: 'finished', songId: 'demo', seq: index, at: then.toISOString(), before: states[index - 1], after: states[index], changes: [{ note: 'x'.repeat(5000) }] }));
  }
  await keep(join(follow, 'history.jsonl'), lines.join('\n') + '\n');
  await writeFile(join(dir, 'song.json'), JSON.stringify({ name: 'Made Up Tune', bpm: 99, tracks: {} }));
  return { song: { id: 'demo', dir }, follow, states };
}

const files = async (follow) => (await Promise.all(['states', 'blobs'].map(async (part) => (await readdir(join(follow, part))).map((name) => part + '/' + name)))).flat();

test('a song with 1,500 entries, opened, reopened and followed, keeps every file', async () => {
  const { song, follow, states } = await longHistory(1500);
  const had = await files(follow);
  const told = await readFile(join(follow, 'history.jsonl'), 'utf8');
  const open = async () => {
    const recorder = followRecorder({ songs: () => [song] });
    await recorder.load(song);
    return recorder;
  };

  const first = await open();
  await first.close();
  const again = await open();
  let page = await again.page(song);
  assert.equal(page.events.length, 200);
  assert.equal(page.events.at(-1).seq, 1500);

  const kept = await again.state(song);
  again.event({ kind: 'action', phase: 'finished', songId: 'demo', txn: randomUUID(), before: states.at(-1), after: kept.id, changes: [{ note: 'one more' }] });
  page = await again.page(song, page.seq);
  assert.deepEqual(page.events.map((event) => event.seq), [1501]);
  await again.close();
  await (await open()).close();

  const has = new Set(await files(follow));
  assert.deepEqual(had.filter((name) => !has.has(name)), []);
  const history = await readFile(join(follow, 'history.jsonl'), 'utf8');
  assert.equal(history.startsWith(told), true, 'no line of the history is rewritten or dropped');
  assert.equal(history.trimEnd().split('\n').length, 1501);
  assert.equal((await readState(song, states[1])).json.bpm, 101);
});
