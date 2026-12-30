import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Helper } from '../miniapp/node/lib.mjs';
import { cleanup, startMcp, findPython, get, makeSong, pluginRoot, post, rawRequest, repoRoot, startStudio, tempDir } from './_harness.mjs';

// The AI remaster runs an operator-chosen program, so the route takes the
// dashboard session and a typed confirmation.
async function postAi(app, body) {
  const nav = await rawRequest(app.port, 'GET', '/dashboard', { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
  const cookie = nav.headers['set-cookie'][0].split(';')[0];
  const response = await fetch(app.base + '/api/master/ai', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', cookie, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ ...body, confirm: 'AI' }),
  });
  return { status: response.status, data: await response.json() };
}

const python = findPython();
test('slow mastering and ranking do not block reads or each other', async () => {
  const dir = await tempDir('pawmusic-isolated-');
  const helper = new Helper({ pluginRoot: dir, config: () => ({ python }) });
  try {
    await mkdir(join(dir, 'miniapp/node'), { recursive: true });
    await writeFile(join(dir, 'miniapp/node/pawmusic_helper.py'), `
import json, sys, time, os
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if not req["args"].get("read"):
        time.sleep(0.6)
    print(json.dumps({"id": req["id"], "ok": True, "data": os.getpid()}), flush=True)
`);
    const pid = await helper.request('song', { read: true });
    const results = await Promise.all([
      helper.request('master_ai'), helper.request('master_candidates'),
      helper.request('master_ai', { read: true }, 400),
    ]);
    assert.equal(results[2], pid);
    assert.equal(new Set(results).size, 3);
  } finally {
    helper.dispose();
    await cleanup(dir);
  }
});
let temp;
let songDir;
let dataDir;
let studio;
let studio2;

const FAKE = [
  'import hashlib, json, sys',
  'from pathlib import Path',
  'import soundfile as sf',
  'args = sys.argv[1:]',
  'def val(flag): return args[args.index(flag) + 1]',
  'inp = Path(val("--input")); out = Path(val("--output")); prompt_arg = val("--prompt")',
  'prompt = Path(prompt_arg).read_text(encoding="utf-8") if Path(prompt_arg).is_file() else prompt_arg',
  'log = Path(sys.argv[0]).with_suffix(".jsonl")',
  'entry = {"input": str(inp), "output": str(out), "prompt": prompt, "prompt_arg": prompt_arg, "exists": inp.is_file(), "sha": hashlib.sha256(inp.read_bytes()).hexdigest() if inp.is_file() else ""}',
  'with log.open("a", encoding="utf-8") as fh: fh.write(json.dumps(entry) + "\\n")',
  'audio, sr = sf.read(str(inp), always_2d=True, dtype="float32")',
  'sf.write(str(out), audio * 0.5, sr, subtype="FLOAT")',
].join('\n');

async function writeFake(dir, name) {
  const script = join(dir, name + '.py');
  await writeFile(script, FAKE + '\n', 'utf8');
  return { script, log: join(dir, name + '.jsonl') };
}

function templateFor(script) {
  return '"' + python + '" "' + script + '" --input {input} --output {output} --prompt {prompt}';
}

async function waitForJob(base, id) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const response = await get(base, '/api/jobs');
    const job = (response.data.jobs || []).find((item) => item.id === id);
    if (job && job.status !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('render job did not finish in time');
}

async function renderTag(base, tag) {
  const started = await post(base, '/api/render', { id: 'demo', tag });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  const job = await waitForJob(base, started.data.job.id);
  assert.equal(job.status, 'done', JSON.stringify(job.error));
}

test('the AI layer refuses cleanly when unconfigured and the rest of the studio keeps working', async () => {
  delete process.env.PAWMUSIC_SONICMASTER_CMD;
  temp = await tempDir('pawmusic-ai-');
  songDir = join(temp, 'song');
  dataDir = join(temp, 'data');
  await makeSong({
    python,
    root: songDir,
    name: 'ai',
    bpm: 120,
    bars: 1,
    tracks: [{ id: 'keys', notes: [{ beat: 0.0, dur: 0.9, pitch: 72, vel: 100, ch: 0, track: 0 }] }],
  });
  studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: songDir }], python });

  await renderTag(studio.base, 'ai-base');
  const masterPath = join(songDir, 'renders', 'ai-base', 'master.wav');
  const masterBytes = await readFile(masterPath);

  const read = await get(studio.base, '/api/master/ai?id=demo&tag=ai-base');
  assert.equal(read.status, 200, JSON.stringify(read.data));
  assert.equal(read.data.configured, false);
  assert.equal(read.data.exists, false);
  assert.equal(read.data.env, 'PAWMUSIC_SONICMASTER_CMD');
  assert.equal(read.data.output, 'master.ai.wav');
  assert.equal(read.data.master, 'master.wav');
  assert.equal(read.data.comparison_tag, 'ai-base.ai');
  assert.ok(read.data.install && read.data.install.env === 'PAWMUSIC_SONICMASTER_CMD');
  assert.ok(read.data.install.steps.join(' ').includes('stable-audio-open-1.0'));
  assert.ok(read.data.install.steps.join(' ').includes('flan-t5-large'));
  assert.ok(read.data.install.steps.join(' ').includes('3.45 GB'));

  const refused = await postAi(studio, { id: 'demo', tag: 'ai-base', prompt: 'warm' });
  assert.equal(refused.status, 503, JSON.stringify(refused.data));
  assert.equal(refused.data.error.code, 'ai_unconfigured');
  const message = refused.data.error.message;
  for (const needle of ['PAWMUSIC_SONICMASTER_CMD', 'SonicMaster', '3.45 GB', 'stable-audio-open-1.0', 'flan-t5-large', 'Apache-2.0', 'never downloads weights', 'installs packages', 'accepts licences']) {
    assert.ok(message.includes(needle), 'refusal must name ' + needle + ': ' + message);
  }
  await assert.rejects(() => readFile(join(songDir, 'renders', 'ai-base', 'master.ai.wav')), 'refusal must not write master.ai.wav');
  assert.ok((await readFile(masterPath)).equals(masterBytes), 'master.wav must stay byte-identical after refusal');

  // The rest of the studio still works.
  const tags = await get(studio.base, '/api/tags?id=demo');
  assert.equal(tags.status, 200);
  assert.ok(tags.data.tags.some((item) => item.tag === 'ai-base'));
  const audio = await get(studio.base, '/api/render?id=demo&tag=ai-base');
  assert.equal(audio.status, 200);
  assert.ok(audio.data.files.some((file) => file.kind === 'master' && file.name === 'master' && file.exists));

  const badPrompt = await postAi(studio, { id: 'demo', tag: 'ai-base', prompt: 42 });
  assert.equal(badPrompt.status, 400);
  const badTag = await postAi(studio, { id: 'demo', tag: '../evil' });
  assert.equal(badTag.status, 400);
  assert.equal(badTag.data.error.code, 'invalid_name');
});

test('an explicit run writes master.ai.wav, leaves master.wav byte-identical and resolves through the compare tag', async () => {
  const scriptsDir = join(temp, 'scripts');
  await mkdir(scriptsDir, { recursive: true });
  const fake = await writeFake(scriptsDir, 'sonic');
  process.env.PAWMUSIC_SONICMASTER_CMD = templateFor(fake.script);

  await studio.close();
  studio = null;
  studio2 = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: songDir }], python });
  try {
    const folder = join(songDir, 'renders', 'ai-base');
    const masterPath = join(folder, 'master.wav');
    const masterBytes = await readFile(masterPath);
    const masterMtime = (await stat(masterPath)).mtimeMs;

    const prompt = "A singer's warm bus & gentle glue";
    const ran = await postAi(studio2, { id: 'demo', tag: 'ai-base', prompt });
    assert.equal(ran.status, 200, JSON.stringify(ran.data));
    assert.equal(ran.data.exists, true);
    assert.equal(ran.data.configured, true);
    assert.equal(ran.data.output, 'master.ai.wav');
    assert.equal(ran.data.output_path, 'renders/ai-base/master.ai.wav');
    assert.equal(ran.data.comparison_tag, 'ai-base.ai');
    assert.equal(ran.data.result.prompt, prompt);
    assert.equal(ran.data.result.sample_rate, 48000);
    assert.equal(ran.data.result.channels, 2);
    assert.ok(ran.data.result.seconds > 0);
    assert.ok(ran.data.note.includes('master.wav'));

    // Deterministic master untouched.
    assert.ok((await readFile(masterPath)).equals(masterBytes), 'master.wav must stay byte-identical');
    assert.equal((await stat(masterPath)).mtimeMs, masterMtime, 'master.wav mtime must not change');

    // AI output is a real WAV, different from the deterministic master.
    const aiPath = join(folder, 'master.ai.wav');
    const aiBytes = await readFile(aiPath);
    assert.ok(aiBytes.length > 1000);
    assert.equal(aiBytes.subarray(0, 4).toString('latin1'), 'RIFF');
    assert.ok(!aiBytes.equals(masterBytes));

    // The command got the prompt as one literal argument and a copy of the master as input.
    const calls = (await readFile(fake.log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].prompt, prompt);
    assert.equal(calls[0].exists, true);
    assert.notEqual(calls[0].input, masterPath);
    assert.ok(calls[0].output.includes('.master.ai.out.'));

    // GET reads the last result without invoking the command again.
    const read = await get(studio2.base, '/api/master/ai?id=demo&tag=ai-base&fresh=1');
    assert.equal(read.status, 200);
    assert.equal(read.data.exists, true);
    assert.equal(read.data.result.prompt, prompt);
    assert.equal((await readFile(fake.log, 'utf8')).trim().split('\n').length, 1, 'GET must not run the command');

    // The existing compare mechanism resolves the synthetic tag '<tag>.ai' to master.ai.wav.
    const compareAudio = await get(studio2.base, '/api/audio?id=demo&tag=ai-base.ai&kind=master&name=master');
    assert.equal(compareAudio.status, 200);
    const compareBytes = Buffer.from(await (await studio2.fetch(studio2.base + '/api/audio?id=demo&tag=ai-base.ai&kind=master&name=master')).arrayBuffer());
    assert.ok(compareBytes.equals(aiBytes), 'compare tag must serve master.ai.wav');
    const detBytes = Buffer.from(await (await studio2.fetch(studio2.base + '/api/audio?id=demo&tag=ai-base&kind=master&name=master')).arrayBuffer());
    assert.ok(detBytes.equals(masterBytes), 'the deterministic tag must still serve master.wav');
    await renderTag(studio2.base, 'ai-base.ai');
    const explicit = studio2.base + '/api/audio?id=demo&tag=ai-base&kind=master_ai&name=master';
    const aiResponse = await studio2.fetch(explicit);
    assert.equal(aiResponse.status, 200);
    assert.ok(Buffer.from(await aiResponse.arrayBuffer()).equals(aiBytes));
    const real = await studio2.fetch(studio2.base + '/api/audio?id=demo&tag=ai-base.ai&kind=master&name=master');
    assert.ok(Buffer.from(await real.arrayBuffer()).equals(masterBytes));
    await writeFile(masterPath, aiBytes);
    const stale = await get(studio2.base, '/api/master/ai?id=demo&tag=ai-base');
    assert.equal(stale.data.stale, true);
    assert.equal((await studio2.fetch(explicit)).status, 404);
    await writeFile(masterPath, masterBytes);
    assert.equal(compareAudio.status, 200);

    // MCP tool: listed, refuses when unconfigured, reads and runs when configured.
    const mcpData = join(temp, 'mcp-data');
    await mkdir(mcpData, { recursive: true });
    await writeFile(join(mcpData, 'config.json'), JSON.stringify({ engine: repoRoot, python, songs: [{ id: 'demo', dir: songDir }], plugins: [] }, null, 2) + '\n', 'utf8');
    const unconfigured = startMcp({ mcpData, env: { PAWMUSIC_SONICMASTER_CMD: '' } });
    try {
      const init = await unconfigured.request('initialize', { protocolVersion: '2025-03-26' });
      assert.equal(init.result.serverInfo.name, 'pawmusic');
      const list = await unconfigured.request('tools/list', {});
      const tool = list.result.tools.find((entry) => entry.name === 'studio_master_ai');
      assert.ok(tool, 'studio_master_ai must be listed');
      assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['read', 'songId', 'tag']);
      assert.ok(tool.description.includes('never replacing'));
      assert.ok(tool.description.includes('does not score or rank'));
      const refused = await unconfigured.request('tools/call', { name: 'studio_master_ai', arguments: { songId: 'demo', tag: 'ai-base', read: false } });
      assert.equal(refused.result.isError, true);
      assert.ok(refused.result.content[0].text.includes('Studio Master pane'), refused.result.content[0].text);
      const readOnly = await unconfigured.request('tools/call', { name: 'studio_master_ai', arguments: { songId: 'demo', tag: 'ai-base', read: true } });
      assert.equal(readOnly.result.isError, false, readOnly.result.content[0].text);
      const readData = JSON.parse(readOnly.result.content[0].text);
      assert.equal(readData.exists, true);
      assert.equal(readData.result.prompt, prompt);
    } finally {
      await unconfigured.close();
    }

    // MCP reads the state, but only the dashboard can start a run.
    await renderTag(studio2.base, 'ai-mcp');
    const mcpMasterPath = join(songDir, 'renders', 'ai-mcp', 'master.wav');
    const mcpMasterBytes = await readFile(mcpMasterPath);
    const configured = startMcp({ mcpData, env: { PAWMUSIC_SONICMASTER_CMD: templateFor(fake.script) } });
    try {
      await configured.request('initialize', { protocolVersion: '2025-03-26' });
      const ranMcp = await configured.request('tools/call', { name: 'studio_master_ai', arguments: { songId: 'demo', tag: 'ai-mcp', read: false } });
      assert.equal(ranMcp.result.isError, true);
      assert.ok(ranMcp.result.content[0].text.includes('Studio Master pane'), ranMcp.result.content[0].text);
      assert.ok((await readFile(mcpMasterPath)).equals(mcpMasterBytes));
      await assert.rejects(() => readFile(join(songDir, 'renders', 'ai-mcp', 'master.ai.wav')), 'the connector must not write master.ai.wav');
      assert.equal((await readFile(fake.log, 'utf8')).trim().split('\n').length, 1, 'the connector must not invoke the command');
    } finally {
      await configured.close();
    }
  } finally {
    delete process.env.PAWMUSIC_SONICMASTER_CMD;
  }
});

test('nothing in render, export, candidate or snapshot code or the client invokes the AI layer implicitly', async () => {
  for (const name of ['daw.py', 'project.py']) {
    const text = await readFile(join(repoRoot, 'Tools', name), 'utf8');
    for (const token of ['ai_master', 'SONICMASTER', 'master_ai', 'master.ai.wav']) {
      assert.equal(text.includes(token), false, 'Tools/' + name + ' must not reference ' + token);
    }
  }
  const server = await readFile(join(pluginRoot, 'miniapp', 'node', 'server.mjs'), 'utf8');
  assert.equal((server.match(/request\('master_ai'/g) || []).length, 2, 'only the GET and POST /api/master/ai routes call the helper master_ai command');
  const mcp = await readFile(join(pluginRoot, 'miniapp', 'node', 'pawmusic-mcp.mjs'), 'utf8');
  assert.equal((mcp.match(/'master_ai'/g) || []).length, 1, 'only studio_master_ai calls the helper master_ai command');
  const helper = await readFile(join(pluginRoot, 'miniapp', 'node', 'pawmusic_helper.py'), 'utf8');
  assert.equal((helper.match(/run_master_ai\(/g) || []).length, 1, 'only cmd_master_ai runs the layer');

  const client = await readFile(join(pluginRoot, 'miniapp', 'client', 'master.js'), 'utf8');
  assert.ok(client.includes('AI remaster (experimental)'));
  assert.ok(client.includes('regenerate the audio from renders/') || client.includes('regenerate the audio'));
  assert.ok(client.includes('rather than applying a measured chain'));
  assert.ok(client.includes('left untouched'));
  assert.ok(client.includes('not scored, ranked or called better'));
  assert.ok(client.includes('/api/master/ai'));
  assert.ok(client.includes('playbackModule') && client.includes('setCompare'));
  const aiBlock = client.slice(client.indexOf('// ---- optional AI remaster layer'), client.indexOf('export function renderMaster()'));
  assert.equal(/audio\.play|new Audio|createElement\(['"]audio['"]/.test(aiBlock), false, 'must reuse the existing player, not build a second one');
  assert.equal(/score|rank/i.test(aiBlock.replace(/not scored, ranked|Nothing is scored or ranked|no score or ranking|It is not scored, ranked/g, '')), false, 'AI block must not compute or show a score or ranking');

  const css = await readFile(join(pluginRoot, 'miniapp', 'client', 'master.css'), 'utf8');
  const vars = [...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1]);
  assert.ok(vars.length > 0);
  for (const name of vars) assert.ok(name.startsWith('--mcode-'), 'master.css must use only --mcode-* variables, found ' + name);
});

after(async () => {
  if (studio) await studio.close();
  if (studio2) await studio2.close();
  if (temp) await cleanup(temp);
});
