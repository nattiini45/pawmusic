// An agent with only the connector brings tracks, a clip and the export to target levels. Every level is
// read back with ffmpeg from the engine's own render, not from the code under test.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

// 16 seconds at 120 bpm. The voice is two short phrases in a long silence, so its average level is far
// under its gated loudness; the peaky part is quiet noise with hard hits, so gain alone cannot make it loud.
const MAKE = String.raw`
import sys
from pathlib import Path
import numpy as np
import soundfile as sf
from scipy import signal
root = Path(sys.argv[1]); sys.path.insert(0, sys.argv[2])
import project
R = 48000
rng = np.random.default_rng(7)
def noise(seconds, rms, tilt=0.0):
    x = rng.standard_normal((int(seconds * R), 2))
    if tilt:
        for n in range(1, len(x)):
            x[n] += tilt * x[n - 1]
    return (rms * x / x.std()).astype(np.float32)
def write(name, audio):
    (root / name).parent.mkdir(parents=True, exist_ok=True)
    sf.write(root / name, audio, R, subtype='FLOAT')
project.init_song(root, name='Level', bpm=120.0, bars=8)
voice = np.zeros((16 * R, 2), np.float32)
voice[: 2 * R] = noise(2, 0.05)
voice[8 * R : 10 * R] = noise(2, 0.025)
peaky = noise(16, 0.008)
for at in range(0, 16 * R, R // 2):
    peaky[at : at + 96] += 0.6 * np.sin(np.arange(96) * 2 * np.pi * 1000 / R)[:, None].astype(np.float32)
write('audio/voice.wav', voice)
write('audio/peaky.wav', peaky)
write('audio/quiet.wav', np.zeros((R, 2), np.float32))
flat = noise(8, 0.05)
band = lambda kind, hz: signal.sosfilt(signal.butter(4, hz, kind, fs=R, output='sos'), flat, axis=0).astype(np.float32)
write('boomy.wav', flat + 6 * band('lowpass', 120))
write('thin.wav', band('highpass', 250))
write('nothing.wav', np.zeros((R, 2), np.float32))
for tid, gain in (('Voice', -3.0), ('Peaky', -6.0), ('Quiet', 0.0)):
    project.add_track(root, track_id=tid, kind='stem', source=f'audio/{tid.lower()}.wav', engine={'type': 'audio'}, gain_db=gain, pan=0.0, fx=[], sends={})
song = project.load_song(root)
song['tracks']['Voice']['clips'] = [{'start_bar': 0, 'trim_start_s': 0, 'trim_end_s': 2}, {'start_bar': 4, 'trim_start_s': 8, 'trim_end_s': 10}]
project.save_song(root, song)
`;

const RENDER = String.raw`
import sys
from pathlib import Path
root = Path(sys.argv[1]); sys.path.insert(0, sys.argv[2])
import daw
daw.render_song(root, tag='check', encode_flac=False, measure_loudness=False)
`;

let temp;
let studio;
let mcp;
let dir;
const python = findPython();
const raw = () => readFile(join(dir, 'song.json'), 'utf8');
const song = async () => JSON.parse(await raw());
const sources = async () => Promise.all(['voice', 'peaky', 'quiet'].map(async (name) => createHash('sha256').update(await readFile(join(dir, 'audio', name + '.wav'))).digest('hex')));

// Integrated loudness and true peak of one rendered file, or a stretch of it.
const meter = (file, from = []) => {
  const run = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-nostats', ...from, '-i', join(dir, 'renders', 'check', file), '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8' });
  const summary = run.stderr.split('Summary:').at(-1);
  return { lufs: Number(/I:\s+(-?[0-9.]+)/.exec(summary)[1]), peak: Number(/Peak:\s+(-?[0-9.]+|-inf)/.exec(summary)[1]) };
};
const render = () => execFileSync(python, ['-B', '-c', RENDER, dir, join(repoRoot, 'Tools')], { timeout: 120000 });
const heard = (file, from) => { render(); return meter(file, from); };
const near = (value, wanted, by, what) => assert.ok(Math.abs(value - wanted) <= by, what + ': ' + value + ' is not within ' + by + ' of ' + wanted);

const call = async (action, args = {}) => {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args } } });
  const text = reply.result.content[0].text;
  return reply.result.isError ? { error: text, code: reply.result.structuredContent.error.code } : JSON.parse(text);
};
const ok = async (action, args) => {
  const answer = await call(action, args);
  assert.equal(answer.error, undefined, action + ': ' + answer.error);
  return answer;
};
const base = async () => (await ok('get.tools')).base;
const level = async (op) => ok('tools.edit', { base: await base(), ops: [{ op: 'level', ...op }] });
const refused = async (op, reason) => {
  const was = await raw();
  const answer = await call('tools.edit', { base: await base(), ops: [{ op: 'level', ...op }] });
  assert.match(answer.error ?? 'it was accepted', reason);
  assert.equal(await raw(), was, 'nothing was written');
};
// One call is one exact Undo, and the sound files are never touched.
async function oneUndo(write) {
  const [was, files] = [await raw(), await sources()];
  const answer = await write();
  const now = await raw();
  assert.notEqual(now, was, 'the call changed the song');
  await ok('undo');
  assert.equal(await raw(), was, 'one Undo restores the exact file');
  await ok('redo');
  assert.equal(await raw(), now);
  assert.deepEqual(await sources(), files, 'the originals are untouched');
  return answer;
}

before(async () => {
  temp = await tempDir('paw-level-');
  dir = join(temp, 'song');
  execFileSync(python, ['-B', '-c', MAKE, dir, join(repoRoot, 'Tools')], { timeout: 120000 });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('a track that is mostly silence reaches the loudness the meter reads, not its average level', async () => {
  const was = heard('stems/Voice.wav');
  const reply = await oneUndo(() => level({ target: 'track:Voice', to: -18 }));
  const [report] = reply.levels;
  near(report.before.lufs, was.lufs, 0.2, 'measured before');
  near(heard('stems/Voice.wav').lufs, -18, 0.2, 'rendered after');
  near(report.after.lufs, -18, 0.15, 'reported after');
  assert.deepEqual([report.within, report.limited], [true, false]);
  assert.ok(report.reason.includes(report.before.lufs.toFixed(1)) && report.reason.includes('-18.0'), report.reason);
  assert.equal((await song()).tracks.Voice.fx?.length ?? 0, 0, 'gain was enough, so no tool was added');
  await refused({ target: 'track:Voice', to: -18 }, /already is -18\.0 LUFS/);
});

test('peak mode sets the true peak', async () => {
  await oneUndo(() => level({ target: 'track:Voice', to: -9, mode: 'peak' }));
  // Two true-peak meters differ by a few tenths on noise; the meter outside must not read above the target.
  const { peak } = heard('stems/Voice.wav');
  assert.ok(peak <= -8.9 && peak >= -9.5, 'true peak ' + peak);
});

test('one clip is levelled by its own gain and the other is left alone', async () => {
  render();
  const first = meter('stems/Voice.wav', ['-t', '2']);
  const reply = await oneUndo(() => level({ target: 'track:Voice', clip: 1, to: -20 }));
  const clips = (await song()).tracks.Voice.clips;
  assert.deepEqual([clips[0].gain_db ?? 0, typeof clips[1].gain_db], [0, 'number']);
  render();
  // The report is the clip itself; the stem adds the fader and the pan law to both clips alike.
  const second = meter('stems/Voice.wav', ['-ss', '8', '-t', '2']);
  assert.deepEqual(meter('stems/Voice.wav', ['-t', '2']), first);
  near(reply.levels[0].after.lufs, -20, 0.05, 'reported after');
  // Clip 1 is the same noise at half the level (-6.02 dB), so after its gain the two differ by gain - 6.02.
  near(second.lufs - first.lufs, reply.levels[0].gain_db - 6.02, 0.4, 'the two clips against each other');
  await refused({ target: 'track:Voice', clip: 1, to: -5 }, /over the -1 dBTP ceiling, and a clip has no limiter/);
  await refused({ target: 'track:Voice', clip: 2, to: -20 }, /has 2 clips; clip is 0 to 1/);
});

test('a target the peaks do not allow goes through one limiter, under the ceiling, and asking again changes it', async () => {
  const was = heard('stems/Peaky.wav');
  assert.ok(was.peak + (-16 - was.lufs) > 3, 'gain alone would clip: ' + JSON.stringify(was));
  const reply = await oneUndo(() => level({ target: 'track:Peaky', to: -16 }));
  assert.deepEqual([reply.levels[0].limited, reply.levels[0].within], [true, true], JSON.stringify(reply.levels));
  const now = heard('stems/Peaky.wav');
  near(now.lufs, -16, 0.3, 'loudness');
  assert.ok(now.peak <= -0.7, 'peak ' + now.peak);
  await level({ target: 'track:Peaky', to: -19 });
  near(heard('stems/Peaky.wav').lufs, -19, 0.3, 'loudness, asked again');
  assert.deepEqual((await song()).tracks.Peaky.fx.map((s) => s.fx), ['paw:limit']);
});

test('the export reaches its target, by gain or by its own loudness setting', async () => {
  await oneUndo(() => level({ target: 'master', to: -14 }));
  let out = heard('master.wav');
  near(out.lufs, -14, 0.3, 'export loudness');
  assert.ok(out.peak <= -0.7, 'export peak ' + out.peak);
  await ok('tools.edit', { base: await base(), ops: [{ op: 'channel', target: 'master', normalize: true, loudness_target_lufs: -23 }] });
  near(heard('master.wav').lufs, -23, 0.3, 'normalised');
  await oneUndo(() => level({ target: 'master', to: -17 }));
  assert.equal((await song()).master.loudness_target_lufs, -17);
  out = heard('master.wav');
  near(out.lufs, -17, 0.3, 'export loudness with normalising on');
});

test('a level op can be tried first, and keeping it saves what was heard', async () => {
  const was = await raw();
  const tried = await ok('tools.try', { target: 'track:Voice', proposals: [{ name: 'Quieter', why: 'Test a lower voice.', ops: [{ op: 'level', to: -24 }] }] });
  assert.equal(await raw(), was, 'trying saves nothing');
  near(tried.versions[1].levels[0].after.lufs, -24, 0.15, 'tried');
  await oneUndo(() => ok('tools.keep', { proposal: tried.versions[1].proposal }));
  near(heard('stems/Voice.wav').lufs, -24, 0.2, 'kept');
});

test('a locked, muted, silent or impossible level is refused in plain words', async () => {
  await ok('track.lock', { track: 'Voice', locked: true });
  await refused({ target: 'track:Voice', to: -18 }, /Voice is locked; unlock it first/);
  await ok('track.lock', { track: 'Voice', locked: false });
  await refused({ target: 'track:Quiet', to: -18 }, /Quiet is silent, so it has no level to move/);
  await refused({ target: 'track:Voice', to: 0 }, /to/);
  await refused({ target: 'track:Voice' }, /level needs to/);
  await refused({ target: 'track:Voice', to: -18, mode: 'average' }, /mode is loudness or peak/);
  await refused({ target: 'track:Voice', to: -18, amount: 1 }, /does not take 'amount'/);
  await ok('tools.edit', { base: await base(), ops: [{ op: 'channel', target: 'track:Voice', mute: true }] });
  await refused({ target: 'track:Voice', to: -18 }, /not heard in this mix/);
  await ok('undo');
});

test('the low-end range comes from the references given, says which side the mix is on, and changes nothing', async () => {
  const [was, files] = [await raw(), await sources()];
  const under = await ok('tools.suggest', { kind: 'low', references: ['boomy.wav'] });
  const over = await ok('tools.suggest', { kind: 'low', references: ['thin.wav'] });
  assert.equal(under.guide.references, 1);
  assert.ok(under.guide.low_level_db[0] - over.guide.low_level_db[1] > 6, JSON.stringify([under.guide, over.guide]));
  assert.deepEqual(under.measured, over.measured, 'the same mix');
  for (const [found, side] of [[under, 'thinner'], [over, 'heavier']]) {
    const level = found.findings.find((f) => f.problem === 'low_level');
    assert.ok(level.reason.includes(side) && level.reason.includes(found.measured.low_level_db.toFixed(1)), level.reason);
    assert.deepEqual([found.ops, found.proposal], [undefined, undefined], 'it proposes nothing');
  }
  assert.equal((await ok('tools.suggest', { kind: 'low', references: ['boomy.wav', 'thin.wav'] })).guide.references, 2);
  assert.equal(await raw(), was);
  assert.deepEqual(await sources(), files);
  const no = async (args, reason) => {
    const answer = await call('tools.suggest', { kind: 'low', ...args });
    assert.match(answer.error ?? 'it was accepted', reason);
  };
  await no({}, /Give references/);
  await no({ references: ['../boomy.wav'] }, /outside the song folder|does not exist/);
  await no({ references: ['nothing.wav'] }, /silent/i);
});
