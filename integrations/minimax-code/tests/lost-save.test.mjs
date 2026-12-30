// A helper that ends during a save: Studio says what happened to the change, not that it failed.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const python = findPython();

// Ends the helper just before or just after it puts a new song.json in place, when the flag file says so.
const DIE = [
  'import os, sys',
  '_replace = os.replace',
  'def replace(source, target, *a, **k):',
  '    flag = os.environ["PAW_TEST_DIE"]',
  '    when = open(flag).read() if os.path.basename(str(target)) == "song.json" and os.path.exists(flag) else ""',
  '    if when == "before":',
  '        os._exit(9)',
  '    _replace(source, target, *a, **k)',
  '    if when == "after":',
  '        os._exit(9)',
  'os.replace = replace',
].join('\n');

test('a save whose helper ends is reported as saved or not saved, as the song is', async () => {
  const temp = await tempDir('paw-lost-save-');
  const hook = join(temp, 'hook');
  const flag = join(temp, 'die');
  await mkdir(hook);
  await writeFile(join(hook, 'sitecustomize.py'), DIE);
  const before = { PYTHONPATH: process.env.PYTHONPATH, PAW_TEST_DIE: process.env.PAW_TEST_DIE };
  Object.assign(process.env, { PYTHONPATH: hook, PAW_TEST_DIE: flag });
  const root = await makeSong({ python, root: join(temp, 'song'), bars: 1, tracks: [{ id: 'keys', notes: [{ start_beat: 0, dur_beat: 1, pitch: 60, velocity: 90 }] }] });
  const studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
  const gain = async () => JSON.parse(await readFile(join(root, 'song.json'), 'utf8')).tracks.keys.gain_db;
  const fader = (gain_db) => post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db });
  try {
    assert.equal((await fader(-3)).status, 200);

    await writeFile(flag, 'after');
    const saved = await fader(-9);
    assert.equal(await gain(), -9);
    assert.equal(saved.data.error?.code, 'saved_unanswered', JSON.stringify(saved.data));
    assert.match(saved.data.error.message, /was saved.*Do not make it again/);

    await writeFile(flag, 'before');
    const lost = await fader(-12);
    assert.equal(await gain(), -9);
    assert.notEqual(lost.data.error?.code, 'saved_unanswered', JSON.stringify(lost.data));
    assert.match(lost.data.error.message, /Nothing was changed/);

    await rm(flag);
    assert.equal((await fader(-12)).status, 200);
    assert.equal(await gain(), -12);
  } finally {
    await studio.close();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanup(temp);
  }
});
