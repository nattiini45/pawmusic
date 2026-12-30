import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { browserPost, cleanup, get, makeStubEngine, makeStubSong, post, startStudio, tempDir } from './_harness.mjs';

let studio;
let temp;
let engine;
let otherEngine;
let song;

before(async () => {
  temp = await tempDir('pawmusic-config-write-');
  engine = await makeStubEngine(join(temp, 'engine'));
  otherEngine = await makeStubEngine(join(temp, 'engine-two'));
  song = await makeStubSong(join(temp, 'song'));
  studio = await startStudio({ dataDir: join(temp, 'data'), engine, songs: [{ id: 'demo', dir: song }], python: process.execPath });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('concurrent configuration saves from separate clients all succeed and leave valid JSON', async () => {
  const accents = ['blue', 'rose', 'gold', 'teal', 'violet'];
  const results = await Promise.all(
    Array.from({ length: 40 }, (_, index) =>
      browserPost(studio.port, '/api/config', { engine, songs: [song], plugins: [], accent: accents[index % accents.length] })),
  );
  const failed = results.filter((result) => result.status !== 200).map((result) => result.status);
  assert.deepEqual(failed, [], 'every concurrent save should be answered with 200');
  const saved = JSON.parse(await readFile(join(studio.dataDir, 'config.json'), 'utf8'));
  assert.equal(saved.engine, engine);
  assert.ok(accents.includes(saved.accent), 'the file holds one of the saved accents');
  assert.equal((await get(studio.base, '/api/config')).data.accent, saved.accent);
});

test('a wrongly typed configuration field is refused and changes nothing', async () => {
  const path = join(studio.dataDir, 'config.json');
  const before = await readFile(path);
  const saved = await get(studio.base, '/api/config');
  const cases = [
    [{ songs: 'x' }, 'songs'],
    [{ plugins: 'x' }, 'plugins'],
    [{ songs: [song, 42] }, 'songs'],
    [{ plugins: [42] }, 'plugins'],
    [{ engine: 42 }, 'engine'],
    [{ accent: 42 }, 'accent'],
    [{ engine: otherEngine, songs: 'x' }, 'songs'],
    [{ accent: 'rose', plugins: 'x' }, 'plugins'],
  ];
  for (const [body, field] of cases) {
    const result = await post(studio.base, '/api/config', body);
    assert.equal(result.status, 400, JSON.stringify(body) + ' should be refused');
    assert.match(JSON.stringify(result.data), new RegExp(field), JSON.stringify(body) + ' should name the field');
  }
  assert.deepEqual(await readFile(path), before, 'the saved file must be byte-identical');
  const after = await get(studio.base, '/api/config');
  assert.equal(after.data.engine, saved.data.engine);
  assert.equal(after.data.accent, saved.data.accent);
  assert.deepEqual(after.data.songs, saved.data.songs);
  assert.deepEqual(after.data.plugins, saved.data.plugins);
});

test('an engine change and an accent change from two clients both survive', async () => {
  const [engineSave, accentSave] = await Promise.all([
    browserPost(studio.port, '/api/config', { engine: otherEngine, songs: [song], plugins: [] }),
    post(studio.base, '/api/config', { accent: 'teal' }),
  ]);
  assert.equal(engineSave.status, 200);
  assert.equal(accentSave.status, 200);
  const saved = await get(studio.base, '/api/config');
  assert.equal(saved.data.engine, otherEngine);
  assert.equal(saved.data.accent, 'teal');
  assert.deepEqual(saved.data.songs.map((item) => item.dir), [song]);
});
