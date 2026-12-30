import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const notes = Array.from({ length: 16 }, (_, i) => ({ start: i / 2, dur: 0.9, pitch: [52, 59, 64, 68][i % 4], velocity: 96 }));

function wav(samples) {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + samples.length * 2, 4);
  data.write('WAVEfmt ', 8);
  [[16, 16], [1, 20], [1, 22], [44100, 24], [88200, 28], [2, 32], [16, 34]].forEach(([value, at]) => (at === 24 || at === 28 || at === 16 ? data.writeUInt32LE(value, at) : data.writeUInt16LE(value, at)));
  data.write('data', 36);
  data.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((x, i) => data.writeInt16LE(Math.round(x * 32000), 44 + 2 * i));
  return data;
}

test('an agent learns the strings, plays a MIDI track on them and hears the same render twice', async () => {
  const temp = await tempDir('studio-strings-');
  const dataDir = join(temp, 'data'), root = join(temp, 'song'), bank = join(temp, 'bank');
  let studio, mcp;
  try {
    await mkdir(bank);
    await writeFile(join(bank, 'tone.wav'), wav(Array.from({ length: 48000 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 220 * i) / 48000) * Math.exp(-i / 24000))));
    await writeFile(join(bank, 'tone.sfz'), '<region> sample=tone.wav pitch_keycenter=57 lokey=0 hikey=127\n#include "tone.sfzh"\n');
    await writeFile(join(bank, 'tone.sfzh'), 'tune=0\n');
    await makeSong({ python: findPython(), root, bars: 2, tracks: [{ id: 'gtr', notes }] });
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: root }], plugins: [bank] });
    mcp = startMcp({ mcpData: dataDir });
    const call = async (name, args) => (await mcp.request('tools/call', { name, arguments: args })).result;
    const text = (result) => result.content.map((part) => part.text || '').join('\n');

    const listed = text(await call('studio_instruments', {}));
    for (const word of ['recorded', 'modelled', 'Good for', 'Not for', 'clean-arpeggio', 'tight-muted', 'fingered-bass', 'pick_position', 'electric-guitar']) assert.ok(listed.includes(word), word);

    const set = (more) => call('studio_set_engine', { songId: 'demo', track: 'gtr', type: 'strings', ...more });
    const before = await readFile(join(root, 'song.json'), 'utf8');
    for (const wrong of [{ name: 'modelled', settings: { hardnes: 0.5 } }, { name: 'modelled', tuning: 'open-g' }, { preset: 'no-such' }, { name: 'recorded', path: join(temp, 'outside.sfz') }]) {
      const refused = await set(wrong);
      assert.equal(refused.isError, true, JSON.stringify(wrong));
    }
    assert.equal(await readFile(join(root, 'song.json'), 'utf8'), before);

    const sound = async () => {
      const done = await call('studio_render', { songId: 'demo' });
      assert.equal(done.isError, false, text(done));
      for (let i = 0; i < 600; i++) {
        const jobs = JSON.parse(text(await call('studio_jobs', {})));
        const job = (jobs.jobs || jobs)[0];
        if (job.status !== 'running' && job.status !== 'queued') {
          assert.equal(job.status, 'done', JSON.stringify(job));
          break;
        }
        await new Promise((next) => setTimeout(next, 200));
      }
      const folder = join(root, 'renders', 'studio');
      assert.ok((await readdir(folder)).includes('master.wav'));
      return createHash('sha256').update(await readFile(join(folder, 'master.wav'))).digest('hex');
    };
    const heard = new Map();
    for (const choice of [{ preset: 'sustained-lead' }, { name: 'modelled', tuning: 'drop-d', settings: { mute: 0.5 } }, { name: 'recorded', path: join(bank, 'tone.sfz') }]) {
      const done = await set(choice);
      assert.equal(done.isError, false, text(done));
      const first = await sound();
      assert.equal(await sound(), first);
      heard.set(first, choice);
    }
    assert.equal(heard.size, 3);
    assert.deepEqual((await readdir(root, { recursive: true })).filter((name) => name.includes('source48_')), [], 'the song keeps no converted copy of a bank');
    await writeFile(join(bank, 'tone.sfzh'), 'tune=700\n');
    assert.ok(!heard.has(await sound()), 'an edit in an included SFZ file is rendered');
    const spec = JSON.parse(await readFile(join(root, 'song.json'), 'utf8')).tracks.gtr.engine;
    assert.equal(spec.type, 'strings');
    assert.equal(spec.name, 'recorded');
  } finally {
    await mcp?.close();
    await studio?.close();
    await cleanup(temp);
  }
});
