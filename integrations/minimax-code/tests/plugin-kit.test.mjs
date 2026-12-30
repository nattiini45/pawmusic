import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, findPython, makeSong, pluginRoot, repoRoot, startMcp, tempDir } from './_harness.mjs';

// A cold agent connected only over MCP stdio builds a NEW native gain plug-in, the operator
// approves it in a terminal, and the agent routes, renders, reopens and rolls it back.
const python = findPython();
const kitScript = join(pluginRoot, 'miniapp', 'node', 'plugin_kit.py');
const runtime = process.env.PAWMUSIC_HOME || join(repoRoot, '.runtime');
const toolkit = existsSync(join(runtime, 'Copper', 'vendor', 'DPF', 'distrho', 'DistrhoPluginMain.cpp'));
const compiler = spawnSync('g++', ['--version'], { encoding: 'utf8' }).status === 0;
const HALF = { id: 'half-gain', name: 'Half Gain', parameter: { symbol: 'gain', min: 0, max: 2, default: 1 } };
const TRIM = { id: 'quarter-trim', name: 'Quarter Trim', parameter: { symbol: 'trim_amount', min: 0, max: 1, default: 0.25 } };
const NOTES = [0, 1, 2, 3, 4, 5, 6, 7].map((beat, i) => ({ beat, dur: 0.75, pitch: 60 + (i % 4) * 3, vel: 100, ch: 0 }));
const UNITY = { gain_db: 0, ceiling_db: null, true_peak_ceiling_dbtp: null, normalize: false, loudness_target_lufs: null, fx: [] };

async function call(mcp, name, args = {}) {
  const reply = await mcp.request('tools/call', { name, arguments: args });
  const result = reply.result;
  const text = result.content[0].text;
  return { error: result.isError, text, data: result.isError ? result.structuredContent.error : JSON.parse(text) };
}

async function ok(mcp, name, args) {
  const r = await call(mcp, name, args);
  assert.equal(r.error, false, name + ': ' + r.text);
  return r.data;
}

async function refused(mcp, name, args, code) {
  const r = await call(mcp, name, args);
  assert.equal(r.error, true, name + ' should be refused: ' + r.text);
  assert.equal(r.data.code, code, name + ': ' + r.text);
  return r.data;
}

async function setup() {
  const work = await tempDir('pawmusic-kit-');
  const songDir = join(work, 'songs', 'demo');
  await makeSong({ python, root: songDir, bars: 2, tracks: [{ id: 'lead', notes: [] }, { id: 'pad', notes: [], fx: 'builtin:room' }] });
  const mcpData = join(work, 'studio');
  execFileSync(python, ['-c', 'import os,sys; os.makedirs(sys.argv[1], exist_ok=True)', mcpData]);
  // The operator owns this workspace: engine, songs and trusted folders (none) are theirs to set.
  await writeFile(join(mcpData, 'config.json'), JSON.stringify({ engine: repoRoot, python, songs: [{ id: 'demo', dir: songDir }], plugins: [] }));
  return { work, songDir, mcpData };
}

function operator(mcpData, args) {
  return spawnSync(python, ['-B', kitScript, ...args, '--studio-data', mcpData], { encoding: 'utf8', timeout: 60000 });
}

function readWav(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  let pos = 12;
  let fmt;
  while (pos + 8 <= bytes.length) {
    const id = bytes.toString('ascii', pos, pos + 4);
    const size = bytes.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      let tag = bytes.readUInt16LE(body);
      if (tag === 0xfffe) tag = bytes.readUInt16LE(body + 24);
      fmt = { tag, channels: bytes.readUInt16LE(body + 2), rate: bytes.readUInt32LE(body + 4), bits: bytes.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      assert.equal(fmt.tag, 3, 'float WAV');
      assert.equal(fmt.bits, 32);
      const samples = new Float32Array(size / 4);
      for (let i = 0; i < samples.length; i++) samples[i] = bytes.readFloatLE(body + i * 4);
      return { ...fmt, samples };
    }
    pos = body + size + (size % 2);
  }
  throw new Error('no data chunk');
}

const dbfs = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);
const peak = (s) => s.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

async function render(mcp, songDir, tag, viaStudio = false) {
  const job = viaStudio
    ? (await ok(mcp, 'studio_action', { action: 'render', args: { id: 'demo', tag, loudness: false } })).job
    : await ok(mcp, 'studio_render', { songId: 'demo', tag, loudness: false });
  const deadline = Date.now() + 240000;
  for (;;) {
    const { jobs } = await ok(mcp, 'studio_jobs');
    const current = jobs.find((entry) => entry.id === job.id);
    if (current && current.status !== 'running') return { job: current, wav: current.status === 'done' ? readWav(await readFile(join(songDir, 'renders', tag, 'master.wav'))) : null };
    assert.ok(Date.now() < deadline, 'render ' + tag + ' timed out');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function residual(actual, reference, scale) {
  assert.equal(actual.samples.length, reference.samples.length, 'same length');
  let worst = 0;
  for (let i = 0; i < actual.samples.length; i++) worst = Math.max(worst, Math.abs(actual.samples[i] - scale * reference.samples[i]));
  return dbfs(worst);
}

test('a cold MCP client discovers the plug-in kit and every refusal names its code', async () => {
  const { work, songDir, mcpData } = await setup();
  const mcp = startMcp({ mcpData, env: { PAWMUSIC_HOME: join(work, 'no-runtime') } });
  try {
    const init = await mcp.request('initialize', { protocolVersion: '2025-11-25' });
    assert.match(init.result.instructions, /pawmusic:\/\/plugin-kit\/contract/);
    assert.match(init.result.instructions, /plugin_rollback/);
    assert.match(init.result.instructions, /poll studio_jobs for that id/);
    assert.match(init.result.instructions, /"done" alone is not success/);
    assert.match(init.result.instructions, /partial, silent or track_errors/);
    assert.match(init.result.instructions, /Never roll back or undo on your own/);
    const resources = await mcp.request('resources/list', {});
    assert.deepEqual(resources.result.resources.map((r) => r.uri), ['pawmusic://plugin-kit/contract']);
    const read = await mcp.request('resources/read', { uri: 'pawmusic://plugin-kit/contract' });
    const contract = JSON.parse(read.result.contents[0].text);
    assert.equal(contract.template.id, 'gain-v1');
    assert.equal(contract.template.framework.commit, '4238e1c7f0351bbe488d79f0899c540543ac7583');
    assert.equal(contract.toolchain.ready, false, 'no pinned DPF in this runtime');
    assert.ok(contract.steps.some((s) => s.tool === '(operator)'));
    assert.ok(contract.errors.not_approved);
    const order = contract.steps.map((s) => s.tool);
    assert.ok(order.indexOf('studio_jobs') === order.indexOf('studio_render') + 1, 'the contract checks the job right after rendering');
    assert.match(contract.steps.find((s) => s.tool === 'studio_jobs').does, /verdict\.ok true/);
    assert.match(contract.steps.find((s) => s.tool === 'plugin_rollback').does, /^Only when the user asks/);
    const bad = await mcp.request('resources/read', { uri: 'file:///etc/passwd' });
    assert.ok(bad.error, 'only the contract resource is readable');

    const { result: { tools } } = await mcp.request('tools/list', {});
    const names = tools.map((t) => t.name);
    for (const name of ['plugin_kit_contract', 'plugin_build', 'plugin_request_staging', 'plugin_status', 'plugin_route', 'plugin_rollback', 'plugin_unstage']) assert.ok(names.includes(name), name);
    assert.ok(!names.some((name) => /approve/.test(name)), 'no approval tool');
    const staging = tools.find((t) => t.name === 'plugin_request_staging');
    assert.doesNotMatch(staging.description, /Nothing loads/);
    assert.match(staging.description, /isolated probe process/);
    assert.match(staging.description, /get\.config/);
    assert.doesNotMatch(staging.description, /Studio Settings/);
    assert.match(tools.find((t) => t.name === 'studio_jobs').description, /verdict/);
    const build = tools.find((t) => t.name === 'plugin_build');
    assert.deepEqual(Object.keys(build.inputSchema.properties.spec.properties).sort(), ['id', 'name', 'parameter']);

    // Declarative only: no source, path, flags or traversal reach the build.
    await refused(mcp, 'plugin_build', { spec: { ...HALF, source: 'int main(){}' } }, 'invalid_spec');
    await refused(mcp, 'plugin_build', { spec: { ...HALF, id: '../../Tools/x' } }, 'invalid_spec');
    await refused(mcp, 'plugin_build', { spec: { ...HALF, name: 'Half"; system("id' } }, 'invalid_spec');
    await refused(mcp, 'plugin_build', { spec: { ...HALF, parameter: { symbol: 'gain', cflags: '-fplugin=x' } } }, 'invalid_spec');
    await refused(mcp, 'plugin_build', { spec: HALF }, 'toolkit_missing');
    await refused(mcp, 'plugin_request_staging', { songId: 'demo', build: '../../builds/b-000000000000' }, 'unknown_build');
    await refused(mcp, 'plugin_rollback', { songId: 'demo', receipt: '../../approvals' }, 'unknown_receipt');

    // A render that prints silence is not reported as a clean success.
    const empty = await render(mcp, songDir, 'empty');
    assert.equal(empty.job.status, 'done');
    assert.equal(empty.job.verdict.ok, false);
    assert.equal(empty.job.verdict.silent, true);

    // Nothing approved: neither the kit route nor a forged effect stage loads a binary.
    await ok(mcp, 'studio_write_midi', { songId: 'demo', track: 'lead', notes: NOTES });
    await refused(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'half-gain', params: { gain: 0.5 } }, 'not_approved');
    await refused(mcp, 'studio_set_fx', { songId: 'demo', track: 'lead', fx: [{ fx: 'AgentPlugin', plugin: 'half-gain', vst_path: join(work, 'evil.vst3') }] }, 'not_approved');
    const viaStudio = await call(mcp, 'studio_action', { action: 'track.fx', args: { id: 'demo', track: 'lead', fx: [{ fx: 'AgentPlugin', plugin: 'half-gain' }] } });
    assert.equal(viaStudio.error, true, 'the Studio route refuses an unapproved kit stage too');
    assert.match(viaStudio.text, /not approved/);
    const vst = await call(mcp, 'studio_set_fx', { songId: 'demo', track: 'lead', fx: [{ fx: 'VST3Plugin', path: join(work, 'evil.vst3') }] });
    assert.equal(vst.error, true, 'the generic effect guard is unchanged');
    const song = await ok(mcp, 'studio_song', { songId: 'demo' });
    assert.deepEqual(song.song.tracks.lead.fx, [], 'refusals left the chain alone');
    const midi = await ok(mcp, 'studio_action', { action: 'get.midi', args: { id: 'demo', track: 'lead' } });
    assert.equal(midi.inspect.note_count, NOTES.length, 'the good MIDI write survived every refusal');
    const status = await ok(mcp, 'plugin_status', { songId: 'demo' });
    assert.deepEqual([status.builds, status.requests, status.approvals], [[], [], []]);
  } finally {
    await mcp.close();
    await cleanup(work);
  }
});

test('build, approve, route, render, reopen and roll back a new gain plug-in', { skip: !(toolkit && compiler) && 'needs g++ and the pinned DPF runtime (set PAWMUSIC_HOME)' }, async () => {
  const { work, songDir, mcpData } = await setup();
  const env = { PAWMUSIC_HOME: runtime };
  let mcp = startMcp({ mcpData, env });
  try {
    await mcp.request('initialize', { protocolVersion: '2025-11-25' });
    const contract = await ok(mcp, 'plugin_kit_contract');
    assert.equal(contract.toolchain.ready, true, JSON.stringify(contract.toolchain));

    await ok(mcp, 'studio_write_midi', { songId: 'demo', track: 'lead', notes: NOTES });
    await ok(mcp, 'studio_set_master', { songId: 'demo', master: UNITY });
    const dry = await render(mcp, songDir, 'dry');
    assert.equal(dry.job.status, 'done', JSON.stringify(dry.job.error));
    assert.equal(dry.job.verdict.ok, true, JSON.stringify(dry.job.verdict));
    assert.ok(dbfs(peak(dry.wav.samples)) > -30, 'the reference is a real signal');

    const half = await ok(mcp, 'plugin_build', { spec: HALF });
    const trim = await ok(mcp, 'plugin_build', { spec: TRIM });
    for (const [built, spec] of [[half, HALF], [trim, TRIM]]) {
      assert.equal(built.status, 'validated', JSON.stringify(built.validation));
      assert.equal(built.validation.reported.name, spec.name);
      assert.deepEqual(built.validation.reported.parameters, [spec.parameter.symbol]);
      assert.equal(built.validation.checks.bit_exact, true);
      assert.match(built.sha256, /^[0-9a-f]{64}$/);
    }
    assert.notEqual(half.uid, trim.uid);
    assert.notEqual(half.sha256, trim.sha256);
    await refused(mcp, 'plugin_build', { spec: { ...HALF, name: 'Other Name' } }, 'identity_conflict');

    // Requested but not approved: still nothing loads.
    const request = await ok(mcp, 'plugin_request_staging', { songId: 'demo', build: half.build });
    assert.equal(request.status, 'pending_operator');
    assert.match(request.operator_action, new RegExp(request.request));
    assert.match(request.operator_action, /Python interpreter Studio runs for the engine \(Python 3\.11 or newer\)/);
    assert.match(request.operator_action, /studio_action get\.config returns it/);
    assert.doesNotMatch(request.operator_action, /Studio Settings/, 'Studio Settings has no Python control');
    assert.doesNotMatch(request.operator_action, /[\\/](home|Users|tmp)[\\/]/, 'no machine paths');
    await refused(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'half-gain', params: { gain: 0.5 } }, 'not_approved');

    // The operator reviews first; only --confirm TRUST stages the exact bytes.
    const review = operator(mcpData, ['approve', '--request', request.request]);
    assert.equal(review.status, 2, review.stderr);
    assert.match(review.stdout, new RegExp(half.sha256));
    await refused(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'half-gain', params: { gain: 0.5 } }, 'not_approved');
    const approved = operator(mcpData, ['approve', '--request', request.request, '--confirm', 'TRUST']);
    assert.equal(approved.status, 0, approved.stderr);
    const status = await ok(mcp, 'plugin_status', { songId: 'demo' });
    assert.equal(status.approvals.length, 1);
    assert.equal(status.approvals[0].sha256, half.sha256);

    await refused(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'half-gain', params: { gain: 0.5, path: '/x' } }, 'invalid_route');
    await refused(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'half-gain', params: { gain: 3 } }, 'invalid_route');
    await refused(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'quarter-trim' }, 'not_approved');
    await refused(mcp, 'plugin_route', { songId: 'demo', track: 'pad', plugin: 'half-gain' }, 'invalid_route');
    const routed = await ok(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'half-gain', params: { gain: 0.5 } });
    assert.match(routed.receipt, /^rc-[0-9a-f]{16}$/);
    assert.match(routed.session, /^mcp-[0-9a-f]{12}$/);
    assert.equal(routed.track.fx.length, 1);
    assert.equal(routed.track.fx[0].sha256, half.sha256);

    const wet = await render(mcp, songDir, 'wet');
    assert.equal(wet.job.status, 'done', JSON.stringify(wet.job.error));
    assert.deepEqual(wet.job.verdict, { ok: true, partial: false, silent: false, track_errors: {} }, JSON.stringify(wet.job.result.receipt.track_errors));
    assert.ok(dbfs(peak(wet.wav.samples)) > -36, 'the plug-in passes signal');
    const wetResidual = residual(wet.wav, dry.wav, 0.5);
    assert.ok(wetResidual <= -120, 'wet equals 0.5 x the dry reference, residual ' + wetResidual + ' dBFS');
    assert.ok(residual(wet.wav, dry.wav, 1) > -20, 'and differs from the dry render');

    // The Studio server's own render route verifies and loads the same approved bundle.
    const studio = await render(mcp, songDir, 'wet-studio', true);
    assert.equal(studio.job.verdict.ok, true, JSON.stringify(studio.job.verdict));
    assert.equal(residual(studio.wav, wet.wav, 1), -Infinity);

    // A new process (new session) reopens the song and renders the same bytes.
    await mcp.close();
    mcp = startMcp({ mcpData, env });
    await mcp.request('initialize', { protocolVersion: '2025-11-25' });
    const reopened = await render(mcp, songDir, 'reopen');
    assert.equal(reopened.job.status, 'done', JSON.stringify(reopened.job.error));
    assert.equal(residual(reopened.wav, wet.wav, 1), -Infinity, 'reopen renders identically');

    // A changed staged binary fails the render instead of loading.
    const staged = JSON.parse(await readFile(join(mcpData, 'plugin-kit', 'approvals.json'), 'utf8')).approvals[0].binary;
    const original = await readFile(staged);
    await appendFile(staged, Buffer.from([0]));
    const tampered = await render(mcp, songDir, 'tampered');
    assert.equal(tampered.job.status, 'failed');
    assert.equal(tampered.job.error.code, 'plugin_changed', JSON.stringify(tampered.job.error));
    await writeFile(staged, original);
    // So does any other file added to the approved bundle.
    const bundle = JSON.parse(await readFile(join(mcpData, 'plugin-kit', 'approvals.json'), 'utf8')).approvals[0].bundle;
    const extra = join(bundle, 'Contents', 'Resources-extra.txt');
    await writeFile(extra, 'x');
    const widened = await render(mcp, songDir, 'widened');
    assert.equal(widened.job.status, 'failed');
    assert.equal(widened.job.error.code, 'plugin_changed', JSON.stringify(widened.job.error));
    await rm(extra);

    // A refused edit leaves nothing to undo; rollback is by receipt and touches only that chain.
    await refused(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'quarter-trim' }, 'not_approved');
    await refused(mcp, 'plugin_unstage', { songId: 'demo', plugin: 'half-gain' }, 'in_use');

    // A second, different kit plug-in stacks after the first; rollbacks unwind in order.
    const trimRequest = await ok(mcp, 'plugin_request_staging', { songId: 'demo', build: trim.build });
    assert.equal(operator(mcpData, ['approve', '--request', trimRequest.request, '--confirm', 'TRUST']).status, 0);
    const stacked = await ok(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'quarter-trim', params: { trim_amount: 0.25 } });
    assert.deepEqual(stacked.track.fx.map((stage) => stage.plugin), ['half-gain', 'quarter-trim']);
    const both = await render(mcp, songDir, 'stacked');
    assert.equal(both.job.verdict.ok, true, JSON.stringify(both.job.verdict));
    assert.ok(residual(both.wav, dry.wav, 0.125) <= -120, 'stacked equals 0.125 x dry');
    await refused(mcp, 'plugin_rollback', { songId: 'demo', receipt: routed.receipt }, 'stale_receipt');
    await ok(mcp, 'plugin_rollback', { songId: 'demo', receipt: stacked.receipt });
    await ok(mcp, 'plugin_unstage', { songId: 'demo', plugin: 'quarter-trim' });
    const rolled = await ok(mcp, 'plugin_rollback', { songId: 'demo', receipt: routed.receipt });
    assert.equal(rolled.reverted, routed.receipt);
    assert.deepEqual(rolled.track.fx, []);
    await refused(mcp, 'plugin_rollback', { songId: 'demo', receipt: routed.receipt }, 'already_rolled_back');
    const midi = await ok(mcp, 'studio_action', { action: 'get.midi', args: { id: 'demo', track: 'lead' } });
    assert.equal(midi.inspect.note_count, NOTES.length, 'the earlier MIDI write survived rollback');
    const back = await render(mcp, songDir, 'rolled-back');
    assert.equal(residual(back.wav, dry.wav, 1), -Infinity, 'rolled back renders as the dry reference');

    const removed = await ok(mcp, 'plugin_unstage', { songId: 'demo', plugin: 'half-gain' });
    assert.equal(removed.removed, true);
    assert.equal(existsSync(staged), false);
    await refused(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'half-gain', params: { gain: 0.5 } }, 'not_approved');
    if (process.env.PAWMUSIC_KIT_EVIDENCE) {
      for (const tag of ['dry', 'wet', 'reopen', 'rolled-back']) {
        await writeFile(join(process.env.PAWMUSIC_KIT_EVIDENCE, tag + '.wav'), await readFile(join(songDir, 'renders', tag, 'master.wav')));
      }
      await writeFile(join(process.env.PAWMUSIC_KIT_EVIDENCE, 'summary.json'), JSON.stringify({ half, trim, request, routed: { receipt: routed.receipt, session: routed.session, stage: routed.track.fx[0] }, rolled: { receipt: rolled.receipt, reverted: rolled.reverted }, wetResidualDbfs: wetResidual, dryPeakDbfs: dbfs(peak(dry.wav.samples)), wetPeakDbfs: dbfs(peak(wet.wav.samples)) }, null, 2));
    }
  } finally {
    await mcp.close();
    await cleanup(work);
  }
});

test('the generic effect path accepts or refuses an approved kit stage exactly like plugin_route', { skip: !(toolkit && compiler) && 'needs g++ and the pinned DPF runtime (set PAWMUSIC_HOME)' }, async () => {
  const { work, songDir, mcpData } = await setup();
  const mcp = startMcp({ mcpData, env: { PAWMUSIC_HOME: runtime } });
  try {
    await mcp.request('initialize', { protocolVersion: '2025-11-25' });
    const half = await ok(mcp, 'plugin_build', { spec: HALF });
    const request = await ok(mcp, 'plugin_request_staging', { songId: 'demo', build: half.build });
    assert.equal(operator(mcpData, ['approve', '--request', request.request, '--confirm', 'TRUST']).status, 0);
    await ok(mcp, 'studio_write_midi', { songId: 'demo', track: 'lead', notes: NOTES });
    await ok(mcp, 'studio_set_master', { songId: 'demo', master: UNITY });
    const ordinary = await ok(mcp, 'studio_set_fx', { songId: 'demo', track: 'lead', fx: [{ fx: 'Gain', gain_db: -1 }] });
    assert.deepEqual(ordinary.track.fx, [{ fx: 'Gain', gain_db: -1 }], 'ordinary effect edits still work');
    const saved = await readFile(join(songDir, 'song.json'), 'utf8');
    const route = await call(mcp, 'plugin_route', { songId: 'demo', track: 'lead', plugin: 'half-gain', params: { gain: 0.5 } });
    if (route.error) {
      assert.equal(await readFile(join(songDir, 'song.json'), 'utf8'), saved, 'a refused route writes nothing');
      const generic = await refused(mcp, 'studio_set_fx', { songId: 'demo', track: 'lead', fx: [{ fx: 'Gain', gain_db: -1 }, { fx: 'AgentPlugin', plugin: 'half-gain', params: { gain: 0.5 } }] }, route.data.code);
      assert.ok(generic.message);
      assert.equal(await readFile(join(songDir, 'song.json'), 'utf8'), saved, 'a refused chain edit writes nothing');
    } else {
      await ok(mcp, 'plugin_rollback', { songId: 'demo', receipt: route.data.receipt });
      const generic = await ok(mcp, 'studio_set_fx', { songId: 'demo', track: 'lead', fx: [{ fx: 'Gain', gain_db: -1 }, { fx: 'AgentPlugin', plugin: 'half-gain', params: { gain: 0.5 } }] });
      assert.equal(generic.track.fx[1].sha256, half.sha256);
      const job = await render(mcp, songDir, 'generic');
      assert.deepEqual(job.job.verdict, { ok: true, partial: false, silent: false, track_errors: {} });
    }
  } finally {
    await mcp.close();
    await cleanup(work);
  }
});
