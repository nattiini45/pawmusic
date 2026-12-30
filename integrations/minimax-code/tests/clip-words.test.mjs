import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { cleanup, findPython, get, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

// Three sung words on a stem, the first with a consonant gap inside it.
const SING = `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[2])
import numpy as np, soundfile as sf, project
S = 48000
def sung(seconds, midi):
    t = np.arange(int(seconds * S)) / S
    hz = 440.0 * 2 ** ((midi - 69) / 12)
    x = sum(np.sin(2 * np.pi * hz * k * t) / k for k in range(1, 12))
    env = np.minimum(1.0, np.minimum(t / 0.02, (seconds - t) / 0.02))
    return (0.2 * x * env).astype(np.float32)
gap = lambda s: np.zeros(int(round(s * S)), np.float32)
x = np.concatenate([gap(0.2), sung(0.3, 60), gap(0.08), sung(0.32, 62), sung(0.5, 64), gap(0.3), sung(0.5, 60), gap(0.3)])
root = Path(sys.argv[1])
sf.write(root / "stems" / "take.wav", np.stack([x, x], 1), S, subtype="FLOAT")
project.add_track(root, "Vocal", "stem", "stems/take.wav")
`;

test('words: the download waits for its size, typed lyrics need none, and each write is one Undo', async () => {
  const temp = await tempDir('paw-words-');
  const root = join(temp, 'song');
  const home = join(temp, 'words');
  const python = findPython();
  const before = process.env.PAWMUSIC_WORDS_HOME;
  process.env.PAWMUSIC_WORDS_HOME = home;
  let studio, mcp;
  try {
    await makeSong({ python, root, bars: 2 });
    execFileSync(python, ['-B', '-c', SING, root, join(repoRoot, 'Tools')], { timeout: 60000, windowsHide: true });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    const clips = async () => (await get(studio.base, '/api/clip?id=demo&track=Vocal')).data.clips;
    const words = async () => (await clips())[0].words ?? [];

    const status = (await get(studio.base, '/api/clip/words')).data;
    assert.equal(status.supported, true);
    assert.equal(status.engine.installed, false);
    const need = status.models.standard.to_download;
    assert.equal(need, status.engine.bytes + status.models.standard.bytes);

    const unconfirmed = await post(studio.base, '/api/clip/words/download', { model: 'standard', confirm_bytes: need - 1 });
    assert.equal(unconfirmed.status, 400);
    assert.match(unconfirmed.data.error.message, new RegExp(String(need)));
    assert.deepEqual(await readdir(home).catch(() => []), []);

    const without = await post(studio.base, '/api/clip/words', { id: 'demo', track: 'Vocal', clip: 'c1', language: 'en', model: 'standard' });
    assert.equal(without.status, 409);
    assert.equal(without.data.error.code, 'words_missing');
    assert.deepEqual(await words(), []);

    mcp = startMcp({ mcpData: join(temp, 'data') });
    const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'clip.words', args: { id: 'demo', track: 'Vocal', clip: 'c1', language: 'en', model: 'standard', lyrics: 'tender love me', why: 'The words I was given.' } } });
    assert.equal(res.result.isError, false, res.result.content[0].text);
    const placed = JSON.parse(res.result.content[0].text);
    assert.equal(placed.by, 'notes');
    const kept = await words();
    assert.deepEqual(kept.map((w) => w.text), ['tender', 'love', 'me']);
    assert.ok(kept.every((w) => w.unsure));
    assert.ok(Math.abs(kept[2].a - 1.7) < 0.06, JSON.stringify(kept));
    // The change journal has it, with the reason: Learn Mode reads it there.
    const journal = (await get(studio.base, '/api/journal?id=demo')).data;
    assert.match(JSON.stringify(journal), /clip_edit.*The words I was given\./);

    const undone = await post(studio.base, '/api/undo', { id: 'demo' });
    assert.equal(undone.status, 200, JSON.stringify(undone.data));
    assert.deepEqual(await words(), []);

    const locked = await post(studio.base, '/api/track/lock', { id: 'demo', track: 'Vocal', locked: true });
    assert.equal(locked.status, 200, JSON.stringify(locked.data));
    const refused = await post(studio.base, '/api/clip/words', { id: 'demo', track: 'Vocal', clip: 'c1', language: 'en', model: 'standard', lyrics: 'tender love me' });
    assert.equal(refused.status, 409);
    assert.equal(refused.data.error.code, 'track_locked');
    // Refused before the minutes are spent, not after: here there is no finder to run.
    const early = await post(studio.base, '/api/clip/words', { id: 'demo', track: 'Vocal', clip: 'c1', language: 'en', model: 'standard' });
    assert.equal(early.data.error.code, 'track_locked');
    assert.deepEqual(await words(), []);
  } finally {
    if (before === undefined) delete process.env.PAWMUSIC_WORDS_HOME;
    else process.env.PAWMUSIC_WORDS_HOME = before;
    mcp?.close();
    await studio?.close();
    await cleanup(temp);
  }
});
