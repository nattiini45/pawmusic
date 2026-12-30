// A job's record is rewritten when its process ends, while pages and agents keep listing the jobs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { listJobs, studioRenders } from '../miniapp/node/lib.mjs';
import { cleanup, tempDir } from './_harness.mjs';

test('a job whose record is being rewritten never drops out of the lists', async () => {
  const temp = await tempDir('paw-jobs-');
  const dir = join(temp, 'jobs');
  await mkdir(dir, { recursive: true });
  const id = 'abc-000001';
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  const running = { id, kind: 'render_song', songId: 'demo', tag: 'studio', range: false, summary: 'Render', status: 'running', pid, startedAt: 1, finishedAt: null, error: null, result: null };
  await writeFile(join(dir, id + '.result.json'), JSON.stringify({ ok: true, data: { receipt: 'x'.repeat(1_000_000) } }));
  try {
    for (let round = 0; round < 5; round += 1) {
      await writeFile(join(dir, id + '.json'), JSON.stringify(running));
      let settled = false;
      const settling = listJobs(temp).finally(() => { settled = true; });
      // Readers keep arriving while the first one writes the settled record.
      const jobs = [];
      const renders = [];
      while (!settled) {
        jobs.push(listJobs(temp));
        renders.push(studioRenders(temp, 'demo'));
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      for (const list of await Promise.all(jobs)) assert.deepEqual(list.map((job) => job.id), [id], 'the job list, round ' + round);
      for (const list of await Promise.all(renders)) assert.deepEqual(list.map((job) => job.id), [id], 'the render list, round ' + round);
      assert.equal((await settling)[0].status, 'done');
    }
    assert.deepEqual((await readdir(dir)).sort(), [id + '.json', id + '.result.json'], 'nothing is left beside the record');
  } finally {
    await cleanup(temp);
  }
});
