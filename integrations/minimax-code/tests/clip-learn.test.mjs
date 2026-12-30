import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { buildSteps } from '../miniapp/client/learn-steps.mjs';
import { browserPost, cleanup, dashboardCookie, findPython, get, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const STEM = `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[2])
import numpy as np, soundfile as sf, project
t = np.arange(48000 * 2) / 48000
x = (0.2 * sum(np.sin(2 * np.pi * 220 * k * t) / k for k in range(1, 8))).astype(np.float32)
root = Path(sys.argv[1])
sf.write(root / "stems" / "take.wav", np.stack([x, x], 1), 48000, subtype="FLOAT")
project.add_track(root, "Vocal", "stem", "stems/take.wav")
`;

test('Learn Mode says in musician words what each clip edit changed, a person’s and an agent’s', async () => {
  const temp = await tempDir('paw-clip-learn-');
  const root = join(temp, 'song');
  const python = findPython();
  let studio, mcp;
  try {
    await makeSong({ python, root, bars: 2 });
    execFileSync(python, ['-B', '-c', STEM, root, join(repoRoot, 'Tools')], { timeout: 60000, windowsHide: true });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    const cookie = await dashboardCookie(studio.port);
    const asUser = async (path) => (await fetch(studio.base + path, { headers: { cookie, 'sec-fetch-site': 'same-origin' } })).json();
    assert.equal((await browserPost(studio.port, '/api/learn/enable', { enabled: true })).status, 200);
    const read = async () => (await get(studio.base, '/api/clip?id=demo&track=Vocal')).data;
    // The person drags a fade.
    const first = await post(studio.base, '/api/clip/edit', { id: 'demo', track: 'Vocal', base: (await read()).base, ops: [{ op: 'set', clip: 'c1', fade_in_s: 0.5 }], why: 'Set the fade in' });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    // An agent tunes, adds a voice and puts words on the clip, then works on one word.
    mcp = startMcp({ mcpData: join(temp, 'data') });
    const agent = async (ops) => {
      const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'clip.edit', args: { id: 'demo', track: 'Vocal', base: (await read()).base, ops, why: 'Shaping the vocal' } } });
      assert.equal(res.result.isError, false, res.result.content[0].text);
    };
    await agent([{ op: 'tune', clip: 'c1', amount: 0.8 }, { op: 'harmony', clip: 'c1', add: { steps: 2 } }]);
    await agent([{ op: 'words', clip: 'c1', words: [{ a: 0.1, b: 0.8, text: 'tender' }] }]);
    await agent([{ op: 'word', clip: 'c1', index: 0, set: { db: 3, fx: { echo: 0.5 } } }]);

    let steps = [];
    for (let i = 0; i < 100 && steps.length < 4; i += 1) {
      const events = (await asUser('/api/learn/events?since=0&song=demo')).events ?? [];
      steps = buildSteps(events).filter((step) => step.action === 'clip.edit' && step.outcome === 'applied');
      if (steps.length < 4) await new Promise((done) => setTimeout(done, 100));
    }
    const said = steps.map((step) => step.changes.map((c) => [c.label + ' ' + c.before + ' → ' + c.after, ...(c.detail ?? [])]).flat());
    assert.deepEqual(said, [
      ['Vocal fade in 0 s → 0.5 s'],
      ['Vocal pitch correction 0 % → 80 %', 'key none → C major', 'harmony 1 none → voice a third up'],
      ['Vocal words 0 → 1'],
      ['Vocal “tender” level 0.0 dB → +3.0 dB', '“tender” effects none → echo'],
    ]);
    assert.ok(steps.every((step) => step.targets.some((target) => target.kind === 'clips' && target.track === 'Vocal')));
  } finally {
    mcp?.close();
    await studio?.close();
    await cleanup(temp);
  }
});
