// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/creative.live.browser.mjs
// Live against the export for the creative effects, in the real Studio: chop and worn media in a row, a
// chorus kept to one range side by side with a moving filter, a cabinet with the song's own recording and a
// tremolo, and a vocoder playing another track's notes, two of the controls automated. What the engine core
// puts out in Live is recorded during playback and compared with the export sample for sample, from bar 1
// and after a jump. A first pass without the measured automatic values must differ, which shows that the
// comparison can fail. The recorder and the comparison are those of live.core.browser.mjs.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const RATE = 48000;
const IDS = ['drums', 'pad', 'lead', 'voice', 'tune'];
const OUTPUTS = [...IDS, 'master'];
// After a jump the tools have forgotten what they heard: the chop needs one pattern (2 s) again.
const SETTLE = 2 * RATE;

// A small room made of fading noise, written as the song's own recording.
const ROOM = String.raw`
import sys
import numpy as np, soundfile as sf
n = 14400
sound = np.random.default_rng(5).standard_normal((n, 2)) * np.exp(-np.arange(n) / 2400)[:, None] * 0.05
sound[0] = 0.8
sf.write(sys.argv[1], sound.astype('float32'), 48000, subtype='FLOAT')
`;

const RECORDER = 'class PawRecorder extends AudioWorkletProcessor {' +
  'constructor() { super(); this.size = 4096; this.buf = new Float32Array(this.size * 2); this.n = 0; this.at = 0; }' +
  'process(inputs) { const input = inputs[0] || []; const l = input[0]; const r = input[1] || l;' +
  'const frames = l ? l.length : 128; this.now = this.now === undefined || currentFrame > this.now + 128 ? currentFrame : this.now + 128; for (let i = 0; i < frames; i += 1) { if (this.n === 0) this.at = this.now + i;' +
  'this.buf[2 * this.n] = l ? l[i] : 0; this.buf[2 * this.n + 1] = r ? r[i] : 0; this.n += 1;' +
  'if (this.n === this.size) { this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]); this.buf = new Float32Array(this.size * 2); this.n = 0; } }' +
  'return true; } } registerProcessor("paw-recorder", PawRecorder);';


// Records every output of the core node and notes each transport start.
const PAGE = String.raw`
window.__core = {
  async setup(code, ids) {
    const { live } = await import('/live.js');
    this.live = live;
    const ctx = live.ctx;
    const core = live.core;
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    this.rec = {};
    for (const id of ids) {
      const node = new AudioWorkletNode(ctx, 'paw-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit' });
      const rec = { chunks: [] };
      node.port.onmessage = (event) => rec.chunks.push(event.data);
      core.node.connect(node, id === 'master' ? core.masterOutput : core.index.get(id), 0);
      node.connect(sink);
      this.rec[id] = rec;
    }
    this.starts = [];
    const transport = core.transport.bind(core);
    core.transport = (at, offset, loop) => { this.starts.push({ at, offset }); transport(at, offset, loop); };
    return { rate: ctx.sampleRate, latency: core.layout.stem_latency, masterLatency: core.layout.latency, returns: core.returns,
      heard: { whole: core.whole, tracks: live.trackBus.gain.value, master: live.masterBus.gain.value } };
  },
  clear() {
    for (const rec of Object.values(this.rec)) rec.chunks.length = 0;
    this.starts.length = 0;
  },
  take(id) {
    const chunks = this.rec[id].chunks;
    let gaps = 0;
    for (let i = 1; i < chunks.length; i += 1) if (chunks[i].at !== chunks[i - 1].at + chunks[i - 1].data.length / 2) gaps += 1;
    const all = new Float32Array(chunks.reduce((sum, c) => sum + c.data.length, 0));
    let o = 0;
    for (const c of chunks) { all.set(c.data, o); o += c.data.length; }
    const bytes = new Uint8Array(all.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return { at: chunks.length ? chunks[0].at : 0, gaps, data: btoa(bin) };
  },
};
true;
`;


// The export's core run again from the raw stems and printed returns of the render:
// each track before its fader, and the master.
const REFERENCE = String.raw`
import json, sys
from pathlib import Path
import soundfile as sf
sys.path.insert(0, sys.argv[1])
import core_host
song_dir, out = Path(sys.argv[2]), Path(sys.argv[3])
song = json.loads((song_dir / 'song.json').read_text(encoding='utf-8'))
receipt = json.loads((song_dir / 'renders/studio/render_receipt.json').read_text(encoding='utf-8'))
read = lambda name: sf.read(song_dir / '.paw_cache' / name, dtype='float32', always_2d=True)[0]
inputs = {('track', t): read(name) for t, name in receipt['raw_files'].items()}
inputs.update({('return', r): read(name) for r, name in receipt.get('raw_returns', {}).items()})
import native_tools
with native_tools.song_data(song_dir):
    outputs, again = core_host.render(song, inputs, 0, receipt['frames'], kinds=('post', 'track', 'master'))
for (kind, name), audio in outputs.items():
    if kind == 'post':
        (out / (name + '.f32')).write_bytes(audio.tobytes())
master = sf.read(song_dir / 'renders/studio/master.wav', dtype='float32', always_2d=True)[0]
(out / 'master.f32').write_bytes(master.tobytes())
print(json.dumps({'export': receipt['native']['outputs'], 'again': again['outputs'], 'returns': sorted(receipt.get('raw_returns', {}))}))
`;


// Frames of the recording that differ from the export, from song frame 'from' of a start on.
function compare(recording, start, latency, stem, from, frames) {
  const base = start.at - recording.at + latency - start.offset;
  let different = 0;
  let first = -1;
  let worst = 0;
  for (let song = from; song < from + frames; song += 1) {
    for (let c = 0; c < 2; c += 1) {
      const got = recording.data[2 * (base + song) + c];
      const want = stem[2 * song + c];
      if (got !== want) {
        different += 1;
        if (first < 0) first = song;
        worst = Math.max(worst, Math.abs(got - want));
      }
    }
  }
  return { different, first, worst, frames };
}


const tmp = await tempDir('paw-creative-live-');
const dir = join(tmp, 'song');
const results = { checks: [], measures: {} };
const check = (name, ok, detail) => results.checks.push({ name, ok: Boolean(ok), detail });
let studio;
let browser;
try {
  const kit = Array.from({ length: 16 }, (_, i) => ({ beat: i, dur: 0.25, pitch: i % 2 === 0 ? 36 : 38, vel: 120, ch: 9, track: 0 }));
  const run8 = (pitches) => Array.from({ length: 16 }, (_, i) => ({ beat: i, dur: 0.9, pitch: pitches[i % pitches.length], vel: 100, ch: 0, track: 0 }));
  const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
  await makeSong({ python: findPython(), root: dir, bars: 4, tracks: [
    { id: 'drums', engine: synth('kit'), gain_db: -8, notes: kit },
    { id: 'pad', engine: synth('saw'), gain_db: -14, notes: run8([57, 60, 64, 55]) },
    { id: 'lead', engine: synth('triangle'), gain_db: -10, notes: run8([69, 72, 76, 67]) },
    { id: 'voice', engine: synth('saw'), gain_db: -12, notes: run8([45, 45, 50, 43]) },
    { id: 'tune', engine: synth('triangle'), gain_db: -20, notes: run8([57, 59, 60, 62]) },
  ] });
  await mkdir(join(dir, 'rooms'));
  execFileSync(findPython(), ['-B', '-c', ROOM, join(dir, 'rooms', 'room.wav')]);
  const file = join(dir, 'song.json');
  const song = JSON.parse(await readFile(file, 'utf8'));
  song.tracks.drums.fx = [{ fx: 'paw:chop', id: 'chop' }, { fx: 'paw:media', id: 'media' }];
  song.tracks.pad.fx = [{ fx: 'paw:chorus', id: 'ch', ranges: [{ id: 'r1', lo_hz: 300, hi_hz: 3000 }] },
    { fx: 'paw:filter', id: 'fl', beside: true, params: { type: 'highpass', lfo_oct: 2, note: '1/4' } }];
  song.tracks.pad.automation = { fx: [{ tool: 'ch', param: 'amount_pct', points: [[0, 40], [2, 160], [4, 80]] }, { tool: 'fl', param: 'sweep_pct', points: [[0, 20], [4, 80]] }] };
  song.tracks.lead.fx = [{ fx: 'paw:cabinet', id: 'cab', file: 'rooms/room.wav', params: { distance_pct: 40 } }, { fx: 'paw:ringmod', id: 'trem' }];
  song.tracks.voice.fx = [{ fx: 'paw:vocoder', id: 'voc', notes_from: 'tune' }];
  Object.assign(song.master, { mix: 'core', ceiling_db: -3, limiter: 'true_peak' });
  await writeFile(file, JSON.stringify(song, null, 2) + '\n');
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });

  const started = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (let i = 0; ; i += 1) {
    const job = ((await get(studio.base, '/api/jobs')).data.jobs || []).find((item) => item.kind === 'render_song');
    if (job && job.status === 'done') break;
    if ((job && job.status === 'failed') || i > 600) throw new Error('Render failed: ' + JSON.stringify(job));
    await sleep(200);
  }
  const stems = {};
  const receipt = JSON.parse(execFileSync(findPython(), ['-B', '-c', REFERENCE, join(repoRoot, 'Tools'), dir, tmp], { encoding: 'utf8' }));
  for (const id of OUTPUTS) {
    const bytes = await readFile(join(tmp, id + '.f32'));
    const [key, got] = id === 'master' ? ['master:Master', createHash('sha256').update(bytes).digest('hex')] : ['track:' + id, receipt.again['track:' + id]];
    check(id + ': the reference is the export, by the hash in its receipt', got === receipt.export[key], { got, want: receipt.export[key] });
    stems[id] = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
  }

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions', '--autoplay-policy=no-user-gesture-required',
    '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile'), ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const exceptions = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 60000);
    pending.set(id, (item) => { clearTimeout(timeout); pending.delete(id); if (item.error) reject(new Error(item.error.message)); else resolve(item.result); });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Runtime.enable');
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  async function evaluate(expression) {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  async function until(expression, limit = 400) {
    for (let i = 0; i < limit; i++) {
      if (await evaluate(expression)) return;
      await sleep(100);
    }
    throw new Error(expression + ' timed out ' + JSON.stringify(exceptions.slice(0, 2)));
  }
  const mouse = (type, x, y) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  const press = async (selector) => {
    const pt = await evaluate('(() => { const e = document.querySelector(' + JSON.stringify(selector) + "); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
    await mouse('mouseMoved', pt.x, pt.y);
    await mouse('mousePressed', pt.x, pt.y);
    await mouse('mouseReleased', pt.x, pt.y);
  };
  const seek = (seconds) => evaluate('import("/playback.js").then((p) => p.seek(' + seconds + '))');

  async function run(measured) {
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    await sleep(500);
    await until("document.querySelector('#mode-live[aria-pressed=true]') && document.querySelector('#play:enabled')");
    await until("import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))");
    await sleep(1500);
    if (!measured) await evaluate("import('/core-live.js').then(({ CoreMix }) => { CoreMix.prototype.measure = async () => {}; return true; })");
    await evaluate("(() => { const loop = document.querySelector('#loop'); if (loop.checked) loop.click(); return true; })()");
    await press('#play');
    await until("document.querySelector('#play').textContent === 'Pause'");
    await press('#play');
    await until("document.querySelector('#play').textContent === 'Play'");
    const levels = await evaluate("import('/live.js').then(({ live }) => live.core.measuring.then(() => live.core.levelsFrom))");
    await evaluate(PAGE);
    const audio = await evaluate('__core.setup(' + JSON.stringify(RECORDER) + ', ' + JSON.stringify(OUTPUTS) + ')');
    const take = async () => {
      const out = { starts: await evaluate('__core.starts'), tracks: {} };
      for (const id of OUTPUTS) {
        const rec = await evaluate('__core.take(' + JSON.stringify(id) + ')');
        out.tracks[id] = { at: rec.at, gaps: rec.gaps, data: new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0)) };
      }
      return out;
    };
    await seek(0);
    await sleep(300);
    await evaluate('__core.clear(), true');
    await press('#play');
    await sleep(6000);
    await press('#play');
    await sleep(400);
    const first = await take();
    // A jump: start at bar 3, then move back to bar 2 while playing.
    await seek(4);
    await sleep(200);
    await evaluate('__core.clear(), true');
    await press('#play');
    await sleep(700);
    await seek(2);
    await sleep(4800);
    await press('#play');
    await sleep(400);
    const jump = await take();
    return { audio, first, jump, levels };
  }

  const fake = await run(false);
  const real = await run(true);
  check('the page runs at 48 kHz and plays the whole mix', real.audio.rate === RATE && real.audio.heard.whole === true, real.audio);
  const frames = 5 * RATE;
  const delayOf = (audio, id) => (id === 'master' ? audio.masterLatency : audio.latency);
  const db = (v) => (v ? Math.round(20 * Math.log10(v)) : null);
  for (const id of OUTPUTS) {
    const rec = real.first.tracks[id];
    const result = compare(rec, real.first.starts.at(-1), delayOf(real.audio, id), stems[id], 0, frames);
    results.measures['bar1 ' + id] = { different: result.different, worst_dB: db(result.worst) };
    check(id + ': Live equals the export sample for sample from bar 1', rec.gaps === 0 && result.different === 0, result);
    const start = real.jump.starts.at(-1);
    const after = compare(real.jump.tracks[id], start, delayOf(real.audio, id), stems[id], start.offset + SETTLE, RATE);
    results.measures['jump ' + id] = { different: after.different, worst_dB: db(after.worst) };
    check(id + ': Live equals the export 2 s after a jump', start.offset === 2 * RATE && real.jump.tracks[id].gaps === 0 && after.different === 0, after);
  }
  for (const id of ['drums', 'pad', 'lead', 'voice']) {
    const result = compare(fake.first.tracks[id], fake.first.starts.at(-1), delayOf(fake.audio, id), stems[id], 0, frames);
    check(id + ': without the measured values Live differs, so the comparison can fail', result.different > 0, result);
  }
  check('no page exceptions', exceptions.length === 0, exceptions);
  await send('Browser.close');
} finally {
  for (const item of results.checks) console.log((item.ok ? 'ok   ' : 'FAIL ') + item.name + (item.ok ? '' : ' ' + JSON.stringify(item.detail).slice(0, 400)));
  console.log(JSON.stringify(results.measures));
  if (browser && browser.exitCode === null) {
    await Promise.race([new Promise((resolve) => browser.once('exit', resolve)), sleep(1000)]);
    if (browser.exitCode === null) browser.kill();
  }
  await studio?.close();
  for (let i = 0; i < 10; i++) {
    try { await cleanup(tmp); break; } catch (error) { if (i === 9) throw error; await sleep(350); }
  }
}
assert.equal(results.checks.length, 24, 'Every check ran: ' + results.checks.length);
assert.ok(results.checks.every((c) => c.ok), 'A check failed.');
