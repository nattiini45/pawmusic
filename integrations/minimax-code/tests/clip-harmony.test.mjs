import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { cleanup, dashboardCookie, findPython, get, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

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

test('an agent sets a harmony voice’s level, pan, timing and formant, and each is heard', async () => {
  const temp = await tempDir('paw-clip-harmony-');
  const root = join(temp, 'song');
  const python = findPython();
  let studio, mcp;
  try {
    await makeSong({ python, root, bars: 2 });
    execFileSync(python, ['-B', '-c', STEM, root, join(repoRoot, 'Tools')], { timeout: 60000, windowsHide: true });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    const cookie = await dashboardCookie(studio.port);
    const read = async () => (await get(studio.base, '/api/clip?id=demo&track=Vocal')).data;
    // What Studio and the export play for the clip.
    const printed = async () => {
      const parts = (await get(studio.base, '/api/clip/parts?id=demo&track=Vocal')).data;
      const res = await fetch(studio.base + '/api/clip/audio?id=demo&file=' + encodeURIComponent(parts.parts[0].file), { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
      assert.equal(res.status, 200);
      return Buffer.from(await res.arrayBuffer());
    };
    mcp = startMcp({ mcpData: join(temp, 'data') });
    const agent = async (op) => {
      const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'clip.edit', args: { id: 'demo', track: 'Vocal', base: (await read()).base, ops: [{ op: 'harmony', clip: 'c1', ...op }], why: 'Shaping a harmony' } } });
      assert.equal(res.result.isError, false, res.result.content[0].text);
    };
    const voice = async () => (await read()).clips[0].harmonies?.[0];
    await agent({ add: { steps: 2 } });
    let before = await printed();
    for (const [field, value] of [['level_db', -12], ['pan', -0.6], ['delay_ms', 90], ['formant', 4]]) {
      await agent({ index: 0, set: { [field]: value } });
      assert.equal((await voice())[field], value);
      const after = await printed();
      assert.ok(!after.equals(before), field + ' changed nothing that is heard');
      before = after;
    }
    // Each was one Undo.
    assert.equal((await post(studio.base, '/api/undo', { id: 'demo' })).status, 200);
    assert.equal((await voice()).formant, undefined);
    assert.equal((await voice()).delay_ms, 90);
  } finally {
    mcp?.close();
    await studio?.close();
    await cleanup(temp);
  }
});
