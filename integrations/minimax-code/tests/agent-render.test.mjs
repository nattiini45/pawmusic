// What the server tells an open Studio about renders it did not start: the ids of the song's recent full
// renders of the Studio mix, with the journal and with the song, and never a journal row for a render.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

let studio;
let mcp;
let temp;

before(async () => {
  temp = await tempDir('pawmusic-agent-render-');
  const python = findPython();
  const songDir = join(temp, 'song');
  await makeSong({ python, root: songDir, name: 'agent-render', bpm: 120, bars: 2,
    tracks: [{ id: 'keys', notes: [{ beat: 0.0, dur: 0.9, pitch: 72, vel: 100, ch: 0, track: 0 }] }] });
  const dataDir = join(temp, 'data');
  studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: songDir }], python });
  mcp = startMcp({ mcpData: dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-03-26' });
});

after(async () => {
  if (mcp) await mcp.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

const journal = async () => (await get(studio.base, '/api/journal?id=demo')).data;
const songRenders = async () => (await get(studio.base, '/api/song?id=demo')).data.renders;

async function finished(id) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const job = ((await get(studio.base, '/api/jobs')).data.jobs || []).find((item) => item.id === id);
    if (job && job.status !== 'running') return job;
    await sleep(150);
  }
  throw new Error('render job did not finish in time');
}

async function agentStart(args) {
  const reply = await mcp.request('tools/call', { name: 'studio_render', arguments: { songId: 'demo', ...args } });
  assert.ok(!reply.error && !reply.result.isError, JSON.stringify(reply));
  return JSON.parse(reply.result.content[0].text).id;
}

async function agentRender(args) {
  const id = await agentStart(args);
  const job = await finished(id);
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  return id;
}

test('an agent render of the Studio mix is listed from its start, is a song baseline once finished, and adds no journal row', { timeout: 120000 }, async () => {
  const rows = (await journal()).entries.length;
  const id = await agentStart({});
  assert.deepEqual((await journal()).renders, [id], 'listed while it runs');
  assert.deepEqual(await songRenders(), [], 'a song read now does not count the running render as seen');
  assert.equal((await finished(id)).status, 'done');
  assert.deepEqual((await journal()).renders, [id]);
  assert.deepEqual(await songRenders(), [id]);
  assert.equal((await journal()).entries.length, rows, 'a render is not a change of the song');
});

test('a range render and a render under another tag are not listed; a Studio page\'s own render is', { timeout: 180000 }, async () => {
  const listed = (await journal()).renders;
  await agentRender({ tag: 'other' });
  await agentRender({ start_bar: 0, end_bar: 1 });
  await agentRender({ tag: 'studio', start_bar: 0, end_bar: 1 });
  assert.deepEqual((await journal()).renders, listed);
  const own = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.ok(own.status < 300, JSON.stringify(own.data));
  await finished(own.data.job.id);
  assert.deepEqual((await journal()).renders, [own.data.job.id, ...listed], 'newest first');
  assert.deepEqual(await songRenders(), [own.data.job.id, ...listed]);
});
