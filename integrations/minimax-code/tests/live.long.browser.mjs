// Run explicitly with Node 22+ and Chrome or Edge; it takes about a quarter of an hour:
//   node integrations/minimax-code/tests/live.long.browser.mjs
// A generated song of four minutes: 24 tracks, an EQ and a compressor with an
// automation lane each on twelve, eight saturators, two reverb returns, one
// side-chain and a limited master. Studio plays it from the render cache in
// pieces. The whole master and the first 20 seconds of every track must equal
// the export sample for sample, jumps to ten bars must each start sound, and
// the browser's memory must stay under the limit below. PAW_SONG_SECONDS makes
// a shorter song while working on this file.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const RATE = 48000;
const SECONDS = Number(process.env.PAW_SONG_SECONDS || 240);
const HEAD = Math.min(20, SECONDS) * RATE;
// All of the browser's processes together, private and shared pages counted once each.
const MEMORY_LIMIT_MB = 2000;
const IDS = Array.from({ length: 24 }, (_, i) => 't' + String(i).padStart(2, '0'));

const SONG = String.raw`
import json, sys
from pathlib import Path
import numpy as np, soundfile as sf
sys.path.insert(0, sys.argv[1])
import project
root, seconds = Path(sys.argv[2]), int(sys.argv[3])
project.init_song(root, name='Long', bpm=120.0, bars=seconds // 2)
S, n = 48000, seconds * 48000
t = np.arange(n) / S
ids = ['t%02d' % i for i in range(24)]
rng = np.random.default_rng(1)
for i, tid in enumerate(ids):
    beat = ((t * 2 * (1 + i % 3)) % 1.0)
    hit = np.exp(-beat * (30 if i % 4 == 0 else 6))
    tone = np.sin(2 * np.pi * (55 * 1.19 ** i) * t) + 0.25 * rng.standard_normal(n)
    # Eight-bar sections of different level, so the automatic levels have work.
    level = np.array([0.02, 0.06, 0.04, 0.09])[((t // 16).astype(int) + i) % 4]
    x = (tone * hit * level).astype(np.float32)
    sf.write(str(root / ('stems/%s.wav' % tid)), np.stack([x, x], axis=1), S, subtype='PCM_24')
    project.add_track(root, tid, 'stem', 'stems/%s.wav' % tid)
song = project.load_song(root)
bars = seconds // 2
for i, tid in enumerate(ids):
    track = song['tracks'][tid]
    track['gain_db'] = -6.0
    if i < 12:
        track['fx'] = [{'fx': 'paw:eq', 'id': 'eq', 'params': {'bands': [
            {'id': 'b0', 'type': 'highpass', 'hz': 40}, {'id': 'b1', 'hz': 300 + 70 * i, 'db': -3, 'q': 1.2}, {'id': 'b2', 'hz': 4000, 'db': 2, 'q': 0.8}]}},
            {'fx': 'paw:comp', 'id': 'comp', 'params': {'threshold_db': -30, 'ratio': 3}}]
        track['automation'] = {'fx': [{'tool': 'eq', 'param': 'bands.b1.db', 'points': [[0, -6], [bars, 3]]},
                                      {'tool': 'comp', 'param': 'threshold_db', 'points': [[0, -36], [bars, -24]]}]}
    elif i < 20:
        track['fx'] = [{'fx': 'paw:drive', 'id': 'sat'}]
    elif i == 20:
        track['fx'] = [{'fx': 'paw:comp', 'id': 'duck', 'params': {'threshold_db': -36, 'ratio': 6}, 'key': {'track': ids[0]}}]
    if i % 6 == 1:
        track['sends'] = {'hall': -12}
    if i % 6 == 4:
        track['sends'] = {'room': -12}
song['returns'] = {'hall': {'chain': [{'fx': 'paw:reverb', 'id': 'hall'}], 'gain_db': -6},
                   'room': {'chain': [{'fx': 'paw:reverb', 'id': 'room'}], 'gain_db': -6}}
song['master'].update({'ceiling_db': -1.0, 'limiter': 'true_peak'})
project.save_song(root, song)
`;

// The export's core again, for each track after its tools over the first seconds.
const REFERENCE = String.raw`
import json, sys
from pathlib import Path
import soundfile as sf
sys.path.insert(0, sys.argv[1])
import core_host
song_dir, out, frames = Path(sys.argv[2]), Path(sys.argv[3]), int(sys.argv[4])
song = json.loads((song_dir / 'song.json').read_text(encoding='utf-8'))
receipt = json.loads((song_dir / 'renders/studio/render_receipt.json').read_text(encoding='utf-8'))
inputs = {('track', t): core_host.WavSource(song_dir / '.paw_cache' / name) for t, name in receipt['raw_files'].items()}
outputs, again = core_host.render(song, inputs, 0, frames, kinds=('post',))
for (kind, name), audio in outputs.items():
    (out / (name + '.f32')).write_bytes(audio.tobytes())
master = sf.read(song_dir / 'renders/studio/master.wav', dtype='float32', always_2d=True)[0]
(out / 'master.f32').write_bytes(master.tobytes())
print(json.dumps({'frames': len(master), 'tools': receipt['native']['sha256']}))
`;

const RECORDER = 'class PawRecorder extends AudioWorkletProcessor {' +
  'constructor() { super(); this.size = 16384; this.buf = new Float32Array(this.size * 2); this.n = 0; this.at = 0; this.on = true; this.port.onmessage = (e) => { if (this.n) { this.port.postMessage({ at: this.at, data: this.buf.slice(0, 2 * this.n) }); this.n = 0; } this.on = e.data === "flush" ? this.on : e.data; }; }' +
  'process(inputs) { const input = inputs[0] || []; const l = input[0]; const r = input[1] || l;' +
  'const frames = l ? l.length : 128; this.now = this.now === undefined || currentFrame > this.now + 128 ? currentFrame : this.now + 128; if (!this.on) return true; for (let i = 0; i < frames; i += 1) { if (this.n === 0) this.at = this.now + i;' +
  'this.buf[2 * this.n] = l ? l[i] : 0; this.buf[2 * this.n + 1] = r ? r[i] : 0; this.n += 1;' +
  'if (this.n === this.size) { this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]); this.buf = new Float32Array(this.size * 2); this.n = 0; } }' +
  'return true; } } registerProcessor("paw-recorder", PawRecorder);';

const PAGE = String.raw`
window.__long = {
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
      const rec = { node, chunks: [] };
      node.port.onmessage = (event) => rec.chunks.push(event.data);
      core.node.connect(node, id === 'master' ? core.masterOutput : core.index.get(id), 0);
      node.connect(sink);
      this.rec[id] = rec;
    }
    this.starts = [];
    const transport = core.transport.bind(core);
    core.transport = (at, offset, loop) => { this.starts.push({ at, offset }); transport(at, offset, loop); };
    return { latency: core.layout.stem_latency, masterLatency: core.layout.latency, whole: core.whole };
  },
  stop(id) { this.rec[id].node.port.postMessage(false); },
  flush(id) { this.rec[id].node.port.postMessage('flush'); },
  clock() { return this.live.ctx.currentTime; },
  drain(id) {
    const chunks = this.rec[id].chunks.splice(0);
    const all = new Float32Array(chunks.reduce((sum, c) => sum + c.data.length, 0));
    let o = 0;
    for (const c of chunks) { all.set(c.data, o); o += c.data.length; }
    const bytes = new Uint8Array(all.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return { at: chunks.length ? chunks[0].at : null, data: btoa(bin) };
  },
};
true;
`;

// Memory the browser's processes hold, in MB (Linux only; 0 elsewhere).
function memory(profile) {
  if (process.platform !== 'linux') return 0;
  let kb = 0;
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      if (!readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes(profile)) continue;
      const pss = /^Pss:\s+(\d+)/m.exec(readFileSync('/proc/' + pid + '/smaps_rollup', 'utf8'));
      if (pss) kb += Number(pss[1]);
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error;
    }
  }
  return Math.round(kb / 1024);
}

const tmp = await tempDir('paw-long-');
const dir = join(tmp, 'song');
const profile = join(tmp, 'profile');
const checks = [];
const measures = {};
const check = (name, ok, detail) => { checks.push({ name, ok: Boolean(ok), detail }); console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' ' + JSON.stringify(detail))); };
let studio;
let browser;
let sampler;
try {
  await mkdir(dir, { recursive: true });
  execFileSync(findPython(), ['-B', '-c', SONG, join(repoRoot, 'Tools'), dir, String(SECONDS)], { encoding: 'utf8' });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  let began = Date.now();
  const started = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (let i = 0; ; i += 1) {
    const job = ((await get(studio.base, '/api/jobs')).data.jobs || []).find((item) => item.kind === 'render_song');
    if (job && job.status === 'done') break;
    if ((job && job.status === 'failed') || i > 3600) throw new Error('Render failed: ' + JSON.stringify(job));
    await sleep(500);
  }
  measures.render_s = Math.round((Date.now() - began) / 1000);
  const made = JSON.parse(execFileSync(findPython(), ['-B', '-c', REFERENCE, join(repoRoot, 'Tools'), dir, tmp, String(HEAD)], { encoding: 'utf8', maxBuffer: 1 << 24 }));
  const reference = async (id) => { const b = await readFile(join(tmp, id + '.f32')); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
  const stems = {};
  for (const id of [...IDS, 'master']) stems[id] = await reference(id);
  browser = spawn(exe, ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions', '--autoplay-policy=no-user-gesture-required',
    '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + profile],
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


  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await sleep(500);
  await until("document.querySelector('#mode-live[aria-pressed=true]') && document.querySelector('#play:enabled')", 1200);
  await until("import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))", 1200);
  await sleep(1500);
  await evaluate("(() => { const loop = document.querySelector('#loop'); if (loop.checked) loop.click(); return true; })()");
  sampler = setInterval(() => { measures.peak_mb = Math.max(measures.peak_mb || 0, memory(profile)); }, 2000);
  began = Date.now();
  // The button is off for moments while Studio reads the song again, and a click then does nothing.
  for (let i = 0; ; i += 1) {
    await until("document.querySelector('#play:enabled')", 600);
    await press('#play');
    await sleep(2000);
    if (await evaluate("import('/live.js').then(({ live }) => Boolean(live.ctx && live.buffers && live.buffers.size))")) break;
    assert.ok(i < 30, 'Play never started.');
  }
  await until("document.querySelector('#play').textContent === 'Pause'", 3000);
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Play'");
  await evaluate("import('/live.js').then(({ live }) => { window.__measured = false; live.core.measuring.then(() => { window.__measured = true; }); return true; })");
  await until('window.__measured', 6000);
  measures.load_and_measure_s = Math.round((Date.now() - began) / 1000);
  // Sound seconds per wall second with nothing listening in: under 1 the machine leaves gaps.
  const now = () => evaluate("import('/live.js').then(({ live }) => live.ctx.currentTime)");
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'", 600);
  await sleep(2000);
  const [clock0, wall0] = [await now(), Date.now()];
  await sleep(12000);
  measures.audio_rate_alone = Number(((await now() - clock0) / ((Date.now() - wall0) / 1000)).toFixed(3));
  console.log('audio seconds per wall second, nothing recording: ' + measures.audio_rate_alone);
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Play'");
  await evaluate(PAGE);
  const audio = await evaluate('__long.setup(' + JSON.stringify(RECORDER) + ', ' + JSON.stringify([...IDS, 'master']) + ')');
  check('the whole mix is what is heard', audio.whole === true, audio);
  await seek(0);
  await sleep(500);
  await evaluate('(() => { for (const r of Object.values(__long.rec)) r.chunks.length = 0; __long.starts.length = 0; return true; })()');

  // Takes what has been recorded since the last time and compares it in place.
  const heard = Object.fromEntries([...IDS, 'master'].map((id) => [id, { at: null, frames: 0, compared: 0, different: 0, first: -1, worst: 0 }]));
  const take = async (ids, start) => {
    for (const id of ids) {
      const rec = await evaluate('__long.drain(' + JSON.stringify(id) + ')');
      if (rec.at === null) continue;
      const h = heard[id];
      h.at ??= rec.at;
      const data = new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0));
      const from = start.at - h.at + (id === 'master' ? audio.masterLatency : audio.latency) - start.offset;
      for (let i = 0; i < data.length / 2; i += 1) {
        const song = h.frames + i - from;
        if (song < 0 || song * 2 >= stems[id].length) continue;
        h.compared += 1;
        if (data[2 * i] !== stems[id][2 * song] || data[2 * i + 1] !== stems[id][2 * song + 1]) {
          h.different += 1;
          if (h.first < 0) h.first = song;
          h.worst = Math.max(h.worst, Math.abs(data[2 * i] - stems[id][2 * song]), Math.abs(data[2 * i + 1] - stems[id][2 * song + 1]));
        }
      }
      h.frames += data.length / 2;
    }
  };
  await press('#play');
  await sleep(1000);
  const start = (await evaluate('__long.starts')).at(-1);
  let tracks = [...IDS];
  // By what has arrived, not by the wall clock: a busy machine plays slower than real time.
  const wall = Date.now();
  const clock = await evaluate('__long.clock()');
  const deadline = wall + (made.frames / RATE * 4 + 60) * 1000;
  while (heard.master.compared < made.frames && Date.now() < deadline) {
    await take([...tracks, 'master'], start);
    for (const id of [...tracks]) {
      if (heard[id].compared >= HEAD) { await evaluate('__long.stop(' + JSON.stringify(id) + '), true'); tracks = tracks.filter((other) => other !== id); }
    }
    await sleep(1500);
  }
  measures.audio_per_wall_second = Number(((await evaluate('__long.clock()') - clock) / ((Date.now() - wall) / 1000)).toFixed(3));
  for (const id of [...tracks, 'master']) await evaluate('__long.flush(' + JSON.stringify(id) + '), true');
  await sleep(500);
  await take([...tracks, 'master'], start);
  const whole = heard.master;
  check('the whole master equals the export from bar 1', whole.compared === made.frames && whole.different === 0, { ...whole, frames: made.frames });
  const off = IDS.filter((id) => heard[id].compared < HEAD || heard[id].different);
  check('every track equals the export over its first seconds', off.length === 0, off.map((id) => [id, heard[id]]));
  check('the comparison can fail: a track is not the master', stems.t00.subarray(0, HEAD * 2).some((v, i) => v !== stems.master[i]), null);

  // Ten bars picked by a fixed sequence, jumped to while playing.
  if (await evaluate("document.querySelector('#play').textContent === 'Play'")) await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'", 600);
  let pick = 12345;
  const jumps = [];
  for (let k = 0; k < 10; k += 1) {
    pick = (pick * 1103515245 + 12345) % 2147483648;
    const bar = Math.floor(pick / 65536) % (SECONDS / 2 - 3);
    await evaluate('(() => { __long.rec.master.chunks.length = 0; __long.starts.length = 0; return true; })()');
    const asked = Date.now();
    await seek(bar * 2);
    await until('__long.starts.length > 0', 100);
    await sleep(1800);
    const rec = await evaluate("__long.drain('master')");
    const data = new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0));
    const begin = (await evaluate('__long.starts'))[0];
    const skip = Math.max(0, begin.at + audio.masterLatency - rec.at);
    let loudest = 0;
    for (let i = 2 * skip; i < data.length; i += 1) loudest = Math.max(loudest, Math.abs(data[i]));
    jumps.push({ bar, offset: begin.offset / RATE, loudest: Number(loudest.toFixed(3)), ms: Date.now() - asked });
  }
  measures.jumps = jumps;
  check('jumps to ten bars each start sound there', jumps.every((j) => j.offset === j.bar * 2 && j.loudest > 0.01), jumps);
  await press('#play');
  const state = await evaluate("import('/live.js').then(({ live }) => ({ dropouts: live.dropouts, latePieces: live.latePieces, missed_s: Number(live.missed.toFixed(2)), pieces: [...live.buffers.values()].filter((b) => b.stream).length, alert: document.querySelector('#alert').textContent }))");
  measures.live = state;
  check('every stem was read in pieces and none came late', (state.pieces > 0) === (SECONDS * RATE * 8 * 24 > 600 * 1024 * 1024) && state.latePieces === 0, state);
  check('the browser stayed under ' + MEMORY_LIMIT_MB + ' MB', (measures.peak_mb || 0) < MEMORY_LIMIT_MB, measures.peak_mb);
  check('no page exceptions', exceptions.length === 0, exceptions);
  console.log(JSON.stringify(measures));
  await send('Browser.close');
} finally {
  clearInterval(sampler);
  if (browser && browser.exitCode === null) {
    await Promise.race([new Promise((resolve) => browser.once('exit', resolve)), sleep(1000)]);
    if (browser.exitCode === null) browser.kill();
  }
  await studio?.close();
  for (let i = 0; i < 10; i++) {
    try { await cleanup(tmp); break; } catch (error) { if (i === 9) throw error; await sleep(350); }
  }
}
assert.equal(checks.length, 8, 'Every check ran: ' + checks.length);
assert.ok(checks.every((c) => c.ok), 'A check failed.');
