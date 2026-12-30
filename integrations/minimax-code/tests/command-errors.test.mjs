// A command that fails says why: the engine's own reason, or the field it could not take.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const python = findPython();

test('a failed command names the reason or the field', async () => {
  const temp = await tempDir('paw-command-errors-');
  const root = await makeSong({ python, root: join(temp, 'song'), bars: 1, tracks: [{ id: 'keys', notes: [{ start_beat: 0, dur_beat: 1, pitch: 60, velocity: 90 }] }] });
  const studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
  const run = (operation, fields, id) => post(studio.base, '/api/command', { operation, fields, ...(id ? { id } : {}) });
  try {
    assert.equal((await post(studio.base, '/api/track/lock', { id: 'demo', track: 'keys', locked: true })).status, 200);
    const notes = join(root, 'midi/keys.mid');
    const locked = (await run('midi.transpose', { input: notes, output: notes, semitones: 7 })).data.error;
    assert.match(locked.message, /keys.*lock/i);
    const missing = (await run('midi.inspect', {})).data.error;
    assert.equal(missing.code, 'invalid_value', missing.message);
    assert.match(missing.message, /midi\.inspect: the field input is missing/);
    const withId = (await run('midi.inspect', { input: notes }, 'demo')).data.error;
    assert.match(withId.message, /midi\.inspect takes no song id\. Leave id out/);
    assert.ok(!(locked.message + missing.message + withId.message).includes(temp));
  } finally {
    await studio.close();
    await cleanup(temp);
  }
});
