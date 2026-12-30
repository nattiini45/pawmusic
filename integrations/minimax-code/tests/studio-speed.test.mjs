// What made the most used calls slow, or made one slow call fail the others.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { Helper } from '../miniapp/node/lib.mjs';
import { cleanup, findPython, get, makeSong, pluginRoot, repoRoot, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
const notes = (pitch) => Array.from({ length: 8 }, (_, i) => ({ start_beat: i, dur_beat: 0.5, pitch, velocity: 90, channel: 0 }));
const tracks = (count) => Array.from({ length: count }, (_, i) => ({ id: 'part' + i, notes: notes(48 + i) }));

async function withSong(count, run) {
  const temp = await tempDir('paw-speed-');
  try {
    const root = await makeSong({ python, root: join(temp, 'song'), tracks: tracks(count) });
    await run({ temp, root });
  } finally {
    await cleanup(temp);
  }
}

test('reading the tools of a song does not copy the song for each channel', async () => {
  await withSong(6, ({ root }) => {
    const script = [
      'import copy, json, sys',
      'sys.path[:0] = [sys.argv[1], sys.argv[2]]',
      'import pawmusic_helper as helper',
      'real, copies = copy.deepcopy, []',
      'def counting(value, *rest):',
      '    if isinstance(value, dict) and "tracks" in value and "bars" in value: copies.append(1)',
      '    return real(value, *rest)',
      'copy.deepcopy = counting',
      'data = helper.run("tools_describe", {"engine": sys.argv[3], "song": sys.argv[4]})',
      'print(json.dumps({"copies": len(copies), "channels": len(data["channels"])}), file=sys.stderr)',
    ].join('\n');
    const run = spawnSync(python, ['-B', '-c', script, join(pluginRoot, 'miniapp/node'), join(repoRoot, 'Tools'), repoRoot, root], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const { copies, channels } = JSON.parse(run.stderr.trim().split('\n').pop());
    assert.ok(channels > 6);
    assert.ok(copies <= 1, copies + ' copies of the song for ' + channels + ' channels');
  });
});

// A helper that takes the seconds it is told to, one request at a time, as the real one does.
const SLOW_HELPER = `import json, sys, time
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    time.sleep(request["args"].get("seconds", 0))
    print(json.dumps({"id": request["id"], "ok": True, "data": request["args"]}), flush=True)
`;

async function withSlowHelper(run) {
  const temp = await tempDir('paw-limit-');
  await mkdir(join(temp, 'miniapp/node'), { recursive: true });
  await writeFile(join(temp, 'miniapp/node/pawmusic_helper.py'), SLOW_HELPER);
  const helper = new Helper({ pluginRoot: temp, config: () => ({ python, plugins: [] }) });
  try {
    await helper.ensure();
    await run(helper);
  } finally {
    helper.dispose();
    await cleanup(temp);
  }
}

test('a request that only waited behind others has its whole time limit when its turn comes', async () => {
  await withSlowHelper(async (helper) => {
    const results = await Promise.allSettled([1, 2, 3].map((n) => helper.request('read', { n, seconds: 1 }, 2500)));
    assert.deepEqual(results.map((r) => r.value?.n ?? r.reason.code), [1, 2, 3]);
  });
});

test('a request that itself takes too long still ends the helper', async () => {
  await withSlowHelper(async (helper) => {
    const results = await Promise.allSettled([helper.request('read', { seconds: 30 }, 500), helper.request('read', { seconds: 0 }, 5000)]);
    assert.deepEqual(results.map((r) => r.reason?.code), ['helper_timeout', 'helper_restarting']);
  });
});

test('one request gives the page the notes of every MIDI track', async () => {
  await withSong(3, async ({ temp, root }) => {
    const studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
    try {
      const all = await get(studio.base, '/api/midi/all?id=demo&fresh=1');
      assert.equal(all.status, 200, JSON.stringify(all.data));
      assert.deepEqual(Object.keys(all.data.tracks).sort(), ['part0', 'part1', 'part2']);
      for (const [track, read] of Object.entries(all.data.tracks)) {
        const one = (await get(studio.base, '/api/midi?id=demo&fresh=1&track=' + track)).data.to_json;
        assert.deepEqual([read.to_json.notes, read.to_json.cc, read.to_json.wheel], [one.notes, one.cc || [], one.wheel || []]);
      }
      const page = await readFile(join(pluginRoot, 'miniapp/client/refresh.js'), 'utf8');
      const baseline = page.slice(page.indexOf('export async function readBaseline'), page.indexOf('function printedChannel'));
      assert.match(baseline, /\/api\/midi\/all\?/);
      assert.doesNotMatch(baseline, /\/api\/midi\?/);
    } finally {
      await studio.close();
    }
  });
});

test('a connector without an open Studio keeps one runtime and still sees changed settings', async () => {
  await withSong(1, async ({ temp, root }) => {
    const dataDir = join(temp, 'data');
    await mkdir(dataDir, { recursive: true });
    const settings = { engine: repoRoot, python, songs: [{ id: 'demo', dir: root }], plugins: [] };
    await writeFile(join(dataDir, 'config.json'), JSON.stringify(settings));
    const child = spawn(process.execPath, [join(pluginRoot, 'miniapp/node/pawmusic-mcp.mjs')], { env: { ...process.env, PAWMUSIC_STUDIO_DATA: dataDir }, stdio: ['pipe', 'pipe', 'pipe'] });
    let log = '';
    child.stderr.on('data', (chunk) => { log += chunk; });
    const waiting = new Map();
    createInterface({ input: child.stdout }).on('line', (line) => {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
    });
    let id = 0;
    const call = (action, args) => new Promise((resolve) => {
      waiting.set(++id, (message) => {
        assert.equal(message.result.isError, false, message.result.content[0].text);
        resolve(JSON.parse(message.result.content[0].text));
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'studio_action', arguments: { action, args } } }) + '\n');
    });
    try {
      for (let i = 0; i < 3; i += 1) await call('get.song', { id: 'demo' });
      assert.equal(log.split('studio.helper.started').length - 1, 1, log);
      await writeFile(join(dataDir, 'config.json'), JSON.stringify({ ...settings, songs: [...settings.songs, { id: 'again', dir: root }] }));
      const songs = await call('get.songs', {});
      assert.deepEqual(songs.songs.map((song) => song.id), ['demo', 'again']);
    } finally {
      child.stdin.end();
      await new Promise((resolve) => child.on('exit', resolve));
    }
  });
});

test('setup compiles the Python libraries, which Studio never does for itself', async () => {
  const setup = await readFile(join(repoRoot, 'setup.cmd'), 'utf8');
  const after = setup.slice(setup.search(/^:prepared/m));
  assert.match(after, /-m compileall .*\.venv\\Lib\\site-packages/);
});
