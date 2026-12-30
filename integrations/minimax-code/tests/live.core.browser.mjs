// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/live.core.browser.mjs
// Drives the real Studio on a synthetic song with built-in tools on two tracks
// (one ducked by a third track, both with automatic level) and a whole mix behind
// them: volume and pan automation, a return with plug-in effects and one without,
// a master tool, the older side-chain and the limiter. It renders the song and
// records what the engine core puts out in Live during real playback: each track
// after its tools, and the master. Each recording must equal the export sample
// for sample, from bar 1 and after a jump. What leaves Studio's output limiter
// must be that master 6 dB down, sample for sample, too. A first pass without the measured
// automatic values must differ, which shows the comparison can fail. A last pass
// reads the stems in pieces, as a long song does, and must equal the export too.
// Uses an isolated profile; nothing is written to disk except the temporary song.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const RATE = 48000;
const IDS = ['drums', 'pad', 'lead'];
const OUTPUTS = [...IDS, 'master'];
// Also what leaves the output limiter, which plays the master 6 dB down, 119 frames later at 48 kHz.
const RECORDED = [...OUTPUTS, 'out'];
const HEADROOM = Math.fround(Math.pow(10, -6 / 20));
const LIMITER_FRAMES = 119;

const RECORDER = 'class PawRecorder extends AudioWorkletProcessor {' +
  'constructor() { super(); this.size = 4096; this.buf = new Float32Array(this.size * 2); this.n = 0; this.at = 0; }' +
  'process(inputs) { const input = inputs[0] || []; const l = input[0]; const r = input[1] || l;' +
  'const frames = l ? l.length : 128; this.now = this.now === undefined || currentFrame > this.now + 128 ? currentFrame : this.now + 128; for (let i = 0; i < frames; i += 1) { if (this.n === 0) this.at = this.now + i;' +
  'this.buf[2 * this.n] = l ? l[i] : 0; this.buf[2 * this.n + 1] = r ? r[i] : 0; this.n += 1;' +
  'if (this.n === this.size) { this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]); this.buf = new Float32Array(this.size * 2); this.n = 0; } }' +
  'return true; } } registerProcessor("paw-recorder", PawRecorder);';

// Who may write into the song's levels folder while Live measures: Live, under the name of what it asked to
// keep, and the background mastering preparation, under the names it writes when run alone on a copy.
const WRITERS = String.raw`
import json, shutil, subprocess, sys
from pathlib import Path
tools, node, song, tmp, data = (Path(a) for a in sys.argv[1:6])
sys.path.insert(0, str(tools))
import daw
live = []
for body in json.load(sys.stdin):
    names = {kind: {name: file for k, name, file in body['stems'] if k == kind} for kind in ('track', 'return')}
    live.append(daw._level_store(song, body['data'], names)[1])
copy = tmp / 'prepared'
shutil.copytree(song, copy)
for folder in ('levels', 'master'):
    shutil.rmtree(copy / '.paw_cache' / folder, ignore_errors=True)
request, result = tmp / 'prepare.request.json', tmp / 'prepare.result.json'
request.write_text(json.dumps({'cmd': 'tools_suggest', 'result': str(result), 'args': {'kind': 'master', 'prepare': True,
    'engine': str(tools.parent), 'song': str(copy), 'song_id': 'demo', 'data_dir': str(data), 'kit': str(data / 'plugin-kit')}}), encoding='utf-8')
subprocess.run([sys.executable, '-B', str(node / 'pawmusic_helper.py'), '--job', str(request)], check=True, stdout=sys.stderr)
print(json.dumps({'live': sorted(set(live)), 'prepared': sorted(p.name[:-len('.json.gz')] for p in (copy / '.paw_cache' / 'levels').glob('*.json.gz'))}))
`;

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
      if (id === 'out') live.monitor.connect(node);
      else core.node.connect(node, id === 'master' ? core.masterOutput : core.index.get(id), 0);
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
inputs.update({('return', r): read(name) for r, name in receipt['raw_returns'].items()})
outputs, again = core_host.render(song, inputs, 0, receipt['frames'], kinds=('post', 'track', 'master'))
for (kind, name), audio in outputs.items():
    if kind == 'post':
        (out / (name + '.f32')).write_bytes(audio.tobytes())
master = sf.read(song_dir / 'renders/studio/master.wav', dtype='float32', always_2d=True)[0]
(out / 'master.f32').write_bytes(master.tobytes())
print(json.dumps({'export': receipt['native']['outputs'], 'again': again['outputs'], 'returns': sorted(receipt['raw_returns'])}))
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

const tmp = await tempDir('paw-core-');
const dir = join(tmp, 'song');
const results = { checks: [], measures: {} };
const check = (name, ok, detail) => results.checks.push({ name, ok: Boolean(ok), detail });
let studio;
let browser;
try {
  const kit = Array.from({ length: 16 }, (_, i) => ({ beat: i / 1, dur: 0.25, pitch: i % 2 === 0 ? 36 : 38, vel: 120, ch: 9, track: 0 }));
  const hold = (pitch) => [{ beat: 0, dur: 15.5, pitch, vel: 100, ch: 0, track: 0 }];
  await makeSong({ python: findPython(), root: dir, bars: 4, tracks: [
    { id: 'drums', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, notes: kit },
    { id: 'pad', engine: { type: 'synth', name: 'saw', preset: null, params: {} }, notes: hold(57) },
    { id: 'lead', engine: { type: 'synth', name: 'triangle', preset: null, params: {} }, notes: hold(69) },
  ] });
  const file = join(dir, 'song.json');
  const song = JSON.parse(await readFile(file, 'utf8'));
  song.tracks.pad.fx = [{ fx: 'paw:trim', id: 'duck', auto_level: true, params: { gain_db: -9, duck_db: 15, threshold_db: -30, release_ms: 60 }, key: { track: 'drums' } }];
  song.tracks.lead.fx = [{ fx: 'paw:trim', id: 'ride', auto_level: true }];
  song.tracks.lead.automation = { fx: [{ stage: 0, tool: 'ride', param: 'gain_db', points: [[0, 0], [2, -18], [4, 6]] }] };
  // This lane names its tool only, as an agent may write it; Studio must keep it.
  song.tracks.pad.automation = { gain_db: [[0, -6], [2, 0], [4, -9]], pan: [[0, -0.8], [4, 0.8]],
    fx: [{ tool: 'duck', param: 'gain_db', points: [[0, -9], [2, -3], [4, -12]] }] };
  song.returns = { room: { chain: 'builtin:room', gain_db: -3 }, slap: { chain: [{ fx: 'paw:trim', id: 'r1', params: { gain_db: -2 } }], gain_db: -6 } };
  song.tracks.drums.sends = { room: -8 };
  song.tracks.lead.sends = { slap: -6 };
  Object.assign(song.master, { gain_db: -1, ceiling_db: -3, limiter: 'true_peak', fx: [{ fx: 'paw:trim', id: 'push', params: { gain_db: 9 } }],
    sidechain: { key_track: 'drums', targets: { lead: 0.6 } } });
  await writeFile(file, JSON.stringify(song, null, 2) + '\n');
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });

  const served = await studio.fetch(studio.base + '/engine/paw-core.wasm');
  const bytes = Buffer.from(await served.arrayBuffer());
  check('the Studio host serves the engine folder core', served.status === 200 && served.headers.get('content-type') === 'application/wasm' && bytes.equals(await readFile(join(repoRoot, 'engine', 'paw-core.wasm'))), { status: served.status });

  const started = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (let i = 0; ; i += 1) {
    const job = ((await get(studio.base, '/api/jobs')).data.jobs || []).find((item) => item.kind === 'render_song');
    if (job && job.status === 'done') break;
    if ((job && job.status === 'failed') || i > 300) throw new Error('Render failed: ' + JSON.stringify(job));
    await sleep(200);
  }
  const stems = {};
  const receipt = JSON.parse(execFileSync(findPython(), ['-B', '-c', REFERENCE, join(repoRoot, 'Tools'), dir, tmp], { encoding: 'utf8' }));
  for (const id of OUTPUTS) {
    const bytes = await readFile(join(tmp, id + '.f32'));
    const [key, got] = id === 'master'
      ? ['master:Master', createHash('sha256').update(bytes).digest('hex')]
      : ['track:' + id, receipt.again['track:' + id]];
    check(id + ': the reference is the export, by the hash in its receipt', got === receipt.export[key], receipt);
    stems[id] = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
  }

  browser = spawn(exe, ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions', '--autoplay-policy=no-user-gesture-required',
    '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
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
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 60000);
    pending.set(id, (item) => {
      clearTimeout(timeout);
      pending.delete(id);
      if (item.error) reject(new Error(item.error.message));
      else resolve(item.result);
    });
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
  async function until(expression, limit = 250) {
    for (let i = 0; i < limit; i++) {
      if (await evaluate(expression)) return;
      await sleep(100);
    }
    throw new Error(expression + ' timed out. Status: ' + await evaluate("document.querySelector('#status').textContent + ' | ' + document.querySelector('#alert').textContent") + ' ' + JSON.stringify(exceptions));
  }
  const mouse = (type, x, y) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  const tap = async (pt) => { await mouse('mouseMoved', pt.x, pt.y); await mouse('mousePressed', pt.x, pt.y); await mouse('mouseReleased', pt.x, pt.y); };
  const press = async (selector) => tap(await evaluate('(() => { const e = document.querySelector(' + JSON.stringify(selector) + "); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()"));
  const seek = (seconds) => evaluate('import("/playback.js").then((p) => p.seek(' + seconds + '))');

  // Opens Studio and runs one pass over the song, with or without the measured automatic values.
  async function run(measured, streamed = false) {
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    await sleep(500);
    await until("document.querySelector('#mode-live[aria-pressed=true]') && document.querySelector('#play:enabled')");
    await until("import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))");
    await sleep(1500);
    await evaluate("(() => { const send = window.fetch; window.__keeps = []; window.fetch = (url, init) => { if (String(url) === '/api/levels') { const body = JSON.parse(init.body); if (body.lanes) window.__keeps.push({ data: body.data, stems: body.stems }); } return send(url, init); }; return true; })()");
    if (!measured) await evaluate("import('/core-live.js').then(({ CoreMix }) => { CoreMix.prototype.measure = async () => {}; return true; })");
    await evaluate("(() => { const loop = document.querySelector('#loop'); if (loop.checked) loop.click(); return true; })()");
    if (streamed) await evaluate("import('/state.js').then(({ LIMITS }) => { LIMITS.stream = 0; return true; })");
    // The first Play creates the audio context, loads the stems and builds the core.
    await press('#play');
    await until("document.querySelector('#play').textContent === 'Pause'");
    await press('#play');
    await until("document.querySelector('#play').textContent === 'Play'");
    const levels = await evaluate("import('/live.js').then(({ live }) => live.core.measuring.then(() => live.core.levelsFrom))");
    results.measures[measured ? 'page' : 'fakePage'] = await evaluate("import('/live.js').then(({ live }) => ({ alert: document.querySelector('#alert').textContent, tools: live.core.layout.tools.map((t) => [t.name, t.latency]), key: live.core.measureKey.slice(-200) }))");
    await evaluate(PAGE);
    const audio = await evaluate('__core.setup(' + JSON.stringify(RECORDER) + ', ' + JSON.stringify(RECORDED) + ')');
    await seek(0);
    await sleep(300);
    await evaluate('__core.clear(), true');
    await press('#play');
    await sleep(6000);
    await press('#play');
    await sleep(400);
    const take = async () => {
      const out = { starts: await evaluate('__core.starts'), tracks: {} };
      for (const id of RECORDED) {
        const rec = await evaluate('__core.take(' + JSON.stringify(id) + ')');
        out.tracks[id] = { at: rec.at, gaps: rec.gaps, data: new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0)) };
      }
      return out;
    };
    const first = await take();
    // A jump: start at bar 3, then move back to bar 2 while playing.
    await seek(4);
    await sleep(200);
    await evaluate('__core.clear(), true');
    await press('#play');
    await sleep(700);
    await seek(2);
    await sleep(4300);
    await press('#play');
    await sleep(400);
    const jump = await take();
    const sources = await evaluate("import('/live.js').then(({ live }) => ({ pieces: [...live.buffers.values()].map((b) => Boolean(b.stream)), latePieces: live.latePieces, missed: live.missed }))");
    // Last, a sound thread given more to do than it has time for: the gaps must be counted.
    let behind = null;
    if (streamed) {
      await evaluate("import('/live.js').then(async ({ live }) => { const code = 'registerProcessor(\"paw-burn\", class extends AudioWorkletProcessor { process() { let x = 1; for (let i = 0; i < 4000000; i += 1) x = Math.sqrt(x + i); this.x = x; return true; } });'; await live.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))); window.__burn = new AudioWorkletNode(live.ctx, 'paw-burn'); window.__burn.connect(live.ctx.destination); return true; })");
      await press('#play');
      await sleep(2500);
      behind = await evaluate("import('/live.js').then(({ live }) => ({ dropouts: live.dropouts, missed: live.missed, status: document.querySelector('#status').textContent }))");
      await press('#play');
      await evaluate('window.__burn.disconnect(), true');
    }
    return { audio, first, jump, sources, behind, levels, keeps: await evaluate('window.__keeps') };
  }

  const fake = await run(false);
  const real = await run(true);
  // Without the levels kept by the export, Live measures them itself and keeps them.
  const kept = join(dir, '.paw_cache', 'levels');
  await rm(kept, { recursive: true, force: true });
  const pieces = await run(true, true);
  check('the page runs at 48 kHz', real.audio.rate === RATE, real.audio);
  check('the whole mix is what is heard, with the printed return fed back', real.audio.heard.whole === true && real.audio.heard.tracks === 0
    && real.audio.heard.master === 1 && real.audio.returns.join() === 'room' && receipt.returns.join() === 'room', { audio: real.audio, receipt: receipt.returns });

  const frames = 5 * RATE;
  const delayOf = (audio, id) => (id === 'master' ? audio.masterLatency : audio.latency);
  for (const id of OUTPUTS) {
    const rec = real.first.tracks[id];
    const result = compare(rec, real.first.starts.at(-1), delayOf(real.audio, id), stems[id], 0, frames);
    results.measures['bar1 ' + id] = result;
    check(id + ': Live equals the export sample for sample from bar 1', rec.gaps === 0 && result.different === 0, result);
    const start = real.jump.starts.at(-1);
    // A jump forgets what the tools have heard: the duckers need their release time again.
    const settle = id === 'pad' ? RATE : id === 'master' ? 2 * RATE : 0;
    const after = compare(real.jump.tracks[id], start, delayOf(real.audio, id), stems[id], start.offset + settle, RATE);
    results.measures['jump ' + id] = { ...after, offset: start.offset };
    check(id + ': Live equals the export after a jump', start.offset === 2 * RATE && real.jump.tracks[id].gaps === 0 && after.different === 0, results.measures['jump ' + id]);
  }
  const played = stems.master.map((v) => v * HEADROOM);
  const bar1 = compare(real.first.tracks.out, real.first.starts.at(-1), real.audio.masterLatency + LIMITER_FRAMES, played, 0, frames);
  const start = real.jump.starts.at(-1);
  const jumped = compare(real.jump.tracks.out, start, real.audio.masterLatency + LIMITER_FRAMES, played, start.offset + 2 * RATE, RATE);
  results.measures.output = { bar1, jumped };
  check('what leaves the output limiter is the export 6 dB down, sample for sample, from bar 1 and after a jump',
    real.first.tracks.out.gaps === 0 && real.jump.tracks.out.gaps === 0 && bar1.different === 0 && jumped.different === 0, results.measures.output);
  results.measures.pieces = pieces.sources;
  check('read in pieces: every stem and printed return, none late', pieces.sources.pieces.length === 4 && pieces.sources.pieces.every(Boolean)
    && pieces.sources.latePieces === 0 && real.sources.pieces.every((stream) => !stream), { pieces: pieces.sources, whole: real.sources });
  for (const id of OUTPUTS) {
    const result = compare(pieces.first.tracks[id], pieces.first.starts.at(-1), delayOf(pieces.audio, id), stems[id], 0, frames);
    check(id + ': read in pieces, Live equals the export from bar 1', pieces.first.tracks[id].gaps === 0 && result.different === 0, result);
    const start = pieces.jump.starts.at(-1);
    const settle = id === 'pad' ? RATE : id === 'master' ? 2 * RATE : 0;
    const after = compare(pieces.jump.tracks[id], start, delayOf(pieces.audio, id), stems[id], start.offset + settle, RATE);
    check(id + ': read in pieces, Live equals the export after a jump', start.offset === 2 * RATE && pieces.jump.tracks[id].gaps === 0 && after.different === 0, { ...after, offset: start.offset });
  }
  check('Live takes the levels the export kept beside the song', real.levels === 'kept', real.levels);
  const saved = await readdir(kept).catch(() => []);
  const writers = JSON.parse(execFileSync(findPython(), ['-B', '-c', WRITERS, join(repoRoot, 'Tools'), join(repoRoot, 'integrations', 'minimax-code', 'miniapp', 'node'), dir, tmp, join(tmp, 'data')],
    { encoding: 'utf8', input: JSON.stringify(pieces.keeps) }));
  const [mine] = writers.live;
  const known = new Set([mine, ...writers.prepared].map((name) => name + '.json.gz'));
  check('with none kept, Live measures them and keeps them', pieces.levels === 'measured' && writers.live.length === 1
    && saved.includes(mine + '.json.gz') && saved.every((file) => known.has(file)), { levels: pieces.levels, saved, writers });
  check('sound the computer could not keep up with is counted and said', pieces.behind.dropouts > 0 && pieces.behind.missed > 0.2 && /could not keep up/.test(pieces.behind.status), pieces.behind);
  for (const id of ['pad', 'lead', 'master']) {
    const result = compare(fake.first.tracks[id], fake.first.starts.at(-1), delayOf(fake.audio, id), stems[id], 0, frames);
    results.measures['fake ' + id] = result;
    check(id + ': without the measured values Live differs, so the comparison can fail', result.different > 0, result);
  }
  check('no page exceptions', exceptions.length === 0, exceptions);
  await send('Browser.close');
} finally {
  for (const item of results.checks) console.log((item.ok ? 'ok   ' : 'FAIL ') + item.name + (item.ok ? '' : ' ' + JSON.stringify(item.detail)));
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
assert.equal(results.checks.length, 32, 'Every check ran: ' + results.checks.length);
assert.ok(results.checks.every((c) => c.ok), 'A check failed.');
