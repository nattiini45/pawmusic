// Many files through the running Studio: the same two actions the dialog uses, called as an
// agent calls them, with a saved setting by name, a file that cannot be processed and the
// originals left alone.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { cleanup, findPython, get, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
const tones = (folder, names) => execFileSync(python, ['-c', `
import sys, numpy as np, soundfile as sf
t = np.arange(44100) / 44100
for name in sys.argv[2:]:
    sf.write(sys.argv[1] + "/" + name, 0.4 * np.sin(2 * np.pi * 220 * t), 44100, subtype="PCM_16")
`, folder, ...names]);
const peak = (file) => Number(execFileSync(python, ['-c', 'import sys, numpy as np, soundfile as sf; print(np.abs(sf.read(sys.argv[1])[0]).max())', file]).toString());

test('a folder is processed through the actions, one file a call, and one bad file fails the report', async () => {
  const temp = await tempDir('paw-batch-');
  const root = join(temp, 'song');
  const dataDir = join(temp, 'data');
  const folder = join(temp, 'takes');
  const out = join(temp, 'done');
  let studio, mcp;
  try {
    await makeSong({ python, root, bars: 1, tracks: [{ id: 'keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 100 }] }] });
    await mkdir(folder);
    tones(folder, ['one.wav', 'two.wav']);
    await writeFile(join(folder, 'three.wav'), 'not sound');
    const originals = await Promise.all(['one.wav', 'two.wav', 'three.wav'].map((name) => readFile(join(folder, name))));
    const saved = { format: 1, id: 's00000000000a', what: 'channel', name: 'Half as loud', folder: '', notes: '', tags: [], stages: [{ fx: 'paw:trim', id: 't', v: 1, params: { gain_db: -6.0206 } }] };
    await mkdir(join(root, '.pawmusic', 'settings'), { recursive: true });
    await writeFile(join(root, '.pawmusic', 'settings', saved.id + '.json'), JSON.stringify(saved));

    studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    mcp = startMcp({ mcpData: dataDir });
    const call = async (action, args = {}) => (await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } })).result;
    const run = async (action, args) => {
      const res = await call(action, args);
      assert.equal(res.isError, false, res.content[0].text);
      return JSON.parse(res.content[0].text);
    };

    const listed = await run('get.batch.settings', { id: 'demo' });
    assert.deepEqual(listed.settings.map((entry) => [entry.name, entry.needs]), [['Half as loud', []]]);

    const job = { id: 'demo', folder, out, setting: 'half as loud' };
    const planned = await run('batch.plan', job);
    assert.equal(planned.waiting, 3);
    await assert.rejects(readdir(out), 'planning wrote something');

    let report = await run('batch.run', { ...job, limit: 1 });
    assert.deepEqual([report.done + report.failed, report.complete, report.ok], [1, false, false]);
    report = await run('batch.run', job);
    assert.deepEqual([report.done, report.failed, report.complete, report.ok], [2, 1, true, false]);
    assert.equal(report.files.find((entry) => entry.status === 'failed').file, 'three.wav');
    assert.ok(Math.abs(peak(join(out, 'one.wav')) - 0.2) < 0.002, 'the saved setting was not applied');
    for (const [i, name] of ['one.wav', 'two.wav', 'three.wav'].entries()) assert.ok(originals[i].equals(await readFile(join(folder, name))), name);
    assert.deepEqual((await run('get.batch.report', { out })).report.files, report.files);

    // A channel saved from a song with the settings action is one batch can name.
    const { base } = await run('get.tools', { id: 'demo' });
    await run('tools.edit', { id: 'demo', base, ops: [{ op: 'add', target: 'track:keys', tool: 'paw:trim', params: { gain_db: -12 } }] });
    await run('tools.settings.save', { id: 'demo', target: 'track:keys', name: 'A quarter' });
    const second = join(temp, 'quarter');
    const quiet = await run('batch.run', { folder, out: second, files: ['one.wav'], setting: 'A quarter' });
    assert.equal(quiet.ok, true, JSON.stringify(quiet.files));
    assert.ok(Math.abs(peak(join(second, 'one.wav')) - 0.4 * 10 ** (-12 / 20)) < 0.002, 'the channel saved in the Studio was not applied');

    // The Studio's own route gives the same answer, and a bad job is refused in plain words.
    const same = await post(studio.base, '/api/batch/run', job);
    assert.equal(same.status, 200, JSON.stringify(same.data));
    assert.deepEqual([same.data.done, same.data.ok], [2, false]);
    const refused = await call('batch.run', { folder, out: folder });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /never written over/);
    // Without a song, only the user's own settings are offered.
    assert.deepEqual((await get(studio.base, '/api/batch/settings')).data.settings.map((entry) => entry.name), ['A quarter']);
  } finally {
    mcp?.close?.();
    await studio?.close();
    await cleanup(temp).catch(() => {});
  }
});
