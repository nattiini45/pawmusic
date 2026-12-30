// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/live.ceiling.browser.mjs
// Drives the real Studio on a new synthetic song whose mix runs outside the sound core and whose ceiling works
// hard: tracks with no built-in tool or with one, sends into a return with older effects. What leaves Studio's
// output limiter during real playback must be the export 6 dB down, with every choice of low notes, after a jump,
// and after the choice is changed while it plays. A song of an earlier sound must play as it did. Uses an
// isolated profile; nothing is written to disk except the temporary songs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const RATE = 48000;
// The output limiter's headroom and its delay at 48 kHz.
const HEADROOM = Math.fround(Math.pow(10, -6 / 20));
const LIMITER_FRAMES = 119;
// The built-in reverbs ring for a few seconds; a jump forgets them, so comparisons after one wait this long.
const SETTLE_S = 4;
// Loudest difference allowed between Live and the export once both have heard the same, in dBFS.
const LIMIT_PEAK_DB = -90;

const RECORDER = 'class PawRecorder extends AudioWorkletProcessor {' +
  'constructor() { super(); this.size = 4096; this.buf = new Float32Array(this.size * 2); this.n = 0; this.at = 0; }' +
  'process(inputs) { const input = inputs[0] || []; const l = input[0]; const r = input[1] || l;' +
  'const frames = l ? l.length : 128; this.now = this.now === undefined || currentFrame > this.now + 128 ? currentFrame : this.now + 128; for (let i = 0; i < frames; i += 1) { if (this.n === 0) this.at = this.now + i;' +
  'this.buf[2 * this.n] = l ? l[i] : 0; this.buf[2 * this.n + 1] = r ? r[i] : 0; this.n += 1;' +
  'if (this.n === this.size) { this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]); this.buf = new Float32Array(this.size * 2); this.n = 0; } }' +
  'return true; } } registerProcessor("paw-recorder", PawRecorder);';

// Records the Live mix bus and notes each transport start.
const PAGE = String.raw`
window.__mix = {
  async setup(code, after) {
    const { live } = await import('/live.js');
    this.live = live;
    const ctx = live.ctx;
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    const node = new AudioWorkletNode(ctx, 'paw-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit' });
    this.chunks = [];
    node.port.onmessage = (event) => this.chunks.push(event.data);
    this.starts = [];
    if (live.core) {
      (after ? live.monitor : live.trackBus).connect(node);
      const transport = live.core.transport.bind(live.core);
      live.core.transport = (at, offset, loop) => { this.starts.push({ at, offset, loop }); transport(at, offset, loop); };
    } else {
      // Without the core every strip feeds the output limiter: what goes into it is recorded.
      const bus = ctx.createGain();
      bus.connect(live.monitor);
      bus.connect(node);
      live.monitor = bus;
      const begin = live.startVoices.bind(live);
      live.startVoices = (offset) => {
        const started = begin(offset);
        this.starts.push({ at: Math.round(live.startedAt * ctx.sampleRate), offset: Math.round(live.offset * ctx.sampleRate), loop: null });
        return started;
      };
    }
    const sink = ctx.createGain();
    sink.gain.value = 0;
    node.connect(sink);
    sink.connect(ctx.destination);
    return { rate: ctx.sampleRate, latency: live.core ? live.core.layout.stem_latency : 0, core: Boolean(live.core) };
  },
  clear() { this.chunks.length = 0; this.starts.length = 0; },
  take() {
    let gaps = 0;
    for (let i = 1; i < this.chunks.length; i += 1) if (this.chunks[i].at !== this.chunks[i - 1].at + this.chunks[i - 1].data.length / 2) gaps += 1;
    const all = new Float32Array(this.chunks.reduce((sum, c) => sum + c.data.length, 0));
    let o = 0;
    for (const c of this.chunks) { all.set(c.data, o); o += c.data.length; }
    const bytes = new Uint8Array(all.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return { at: this.chunks.length ? this.chunks[0].at : 0, gaps, data: btoa(bin) };
  },
};
true;
`;

const db = (value) => (value > 0 ? Math.round(2000 * Math.log10(value)) / 100 : -200);

function wav(bytes) {
  let at = 12;
  while (bytes.toString('latin1', at, at + 4) !== 'data') at += 8 + bytes.readUInt32LE(at + 4) + (bytes.readUInt32LE(at + 4) & 1);
  const size = bytes.readUInt32LE(at + 4);
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset + at + 8, bytes.byteOffset + at + 8 + size));
}

// Difference between the recording and the export over [from, to) seconds of the song, for one transport start.
// 'turns' counts the loop passes already made; a loop's export begins at the loop's start.
function compare(rec, start, latency, stem, from, to, turns = 0) {
  const base = start.at - rec.at + latency - start.offset;
  const [back, end] = start.loop || [0, 0];
  let worst = 0;
  let sum = 0;
  let count = 0;
  for (let song = Math.round(from * RATE); song < Math.round(to * RATE); song += 1) {
    const played = song + turns * (end - back);
    for (let c = 0; c < 2; c += 1) {
      const got = rec.data[2 * (base + played) + c];
      assert.notEqual(got, undefined, 'the recording ends before ' + to + ' s');
      const want = stem[2 * (song - back) + c] ?? 0;
      const d = got - want;
      worst = Math.max(worst, Math.abs(d));
      sum += d * d;
      count += 1;
    }
  }
  return { peak_db: db(worst), rms_db: db(Math.sqrt(sum / count)), from, to };
}

const tmp = await tempDir('paw-ceiling-');
const dir = join(tmp, 'song');
const results = { checks: [], measures: {} };
const check = (name, ok, detail) => results.checks.push({ name, ok: Boolean(ok), detail });
let studio;
let browser;
try {
  const kit = Array.from({ length: 32 }, (_, i) => ({ beat: i, dur: 0.25, pitch: i % 2 === 0 ? 36 : 38, vel: 127, ch: 9, track: 0 }));
  const low = [{ beat: 0, dur: 31.5, pitch: 33, vel: 127, ch: 0, track: 0 }];
  await makeSong({ python: findPython(), root: dir, bars: 8, tracks: [
    { id: 'drums', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, notes: kit },
    { id: 'bass', engine: { type: 'synth', name: 'triangle', preset: null, params: {} }, notes: low, pan: -0.2 },
  ] });
  const file = join(dir, 'song.json');
  const write = async (change) => {
    const song = JSON.parse(await readFile(file, 'utf8'));
    change(song);
    await writeFile(file, JSON.stringify(song, null, 2) + '\n');
  };
  await write((song) => {
    song.returns = { room: { chain: 'builtin:room', gain_db: -3 } };
    song.tracks.drums.sends = { room: -8 };
    Object.assign(song.master, { gain_db: 8, ceiling_db: -3, limiter: 'true_peak' });
  });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });

  const render = async (tag) => {
    const started = await post(studio.base, '/api/render', { id: 'demo', tag, final: false });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    for (let i = 0; ; i += 1) {
      const job = ((await get(studio.base, '/api/jobs')).data.jobs || []).filter((item) => item.kind === 'render_song').find((item) => item.id === started.data.job?.id || item.id === started.data.id);
      if (job && job.status === 'done') break;
      if ((job && job.status === 'failed') || i > 400) throw new Error('Render failed: ' + JSON.stringify(job || started.data));
      await sleep(200);
    }
    const receipt = JSON.parse(await readFile(join(dir, 'renders', tag, 'render_receipt.json'), 'utf8'));
    return { audio: wav(await readFile(join(dir, 'renders', tag, 'master.wav'))), limiter: receipt.master.limiter };
  };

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
  async function until(expression, limit = 300) {
    for (let i = 0; i < limit; i++) {
      if (await evaluate(expression)) return;
      await sleep(100);
    }
    throw new Error(expression + ' timed out. Status: ' + await evaluate("document.querySelector('#status').textContent + ' | ' + document.querySelector('#alert').textContent") + ' ' + JSON.stringify(exceptions));
  }
  const press = async (selector) => evaluate('(() => { const e = document.querySelector(' + JSON.stringify(selector) + '); e.click(); return true; })()');
  const playing = async (on) => {
    await press('#play');
    await until("document.querySelector('#play').textContent === '" + (on ? 'Pause' : 'Play') + "'");
  };
  const seek = (seconds) => evaluate('import("/playback.js").then((p) => p.seek(' + seconds + '))');
  const take = async () => {
    const starts = await evaluate('__mix.starts');
    const rec = await evaluate('__mix.take()');
    return { starts, at: rec.at, gaps: rec.gaps, data: new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0)) };
  };
  const slide = (label, value) => evaluate('(() => { const e = document.querySelector(' + JSON.stringify('[aria-label="' + label + '"]') + "); e.value = '" + value + "'; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
  const saved = async (test) => {
    for (let i = 0; i < 100; i += 1) {
      if (test(JSON.parse(await readFile(file, 'utf8')))) return;
      await sleep(100);
    }
    throw new Error('The change was not saved.');
  };


  // Loads Studio on the song as saved, and records what leaves its output limiter.
  async function open() {
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    await sleep(500);
    await until("document.querySelector('#mode-live[aria-pressed=true]') && document.querySelector('#play:enabled')");
    await until("import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))");
    await sleep(1500);
    await evaluate("(() => { const box = document.querySelector('#loop'); if (box.checked) box.click(); return true; })()");
    await playing(true);
    await playing(false);
    await evaluate("import('/live.js').then(({ live }) => live.returnsReady?.() ?? true)");
    await sleep(500);
    await evaluate(PAGE);
    const audio = await evaluate('__mix.setup(' + JSON.stringify(RECORDER) + ', true)');
    await seek(0);
    await sleep(300);
    const held = await evaluate("import('/live.js').then(({ live }) => ({ frames: live.ceilingLatency, lag: live.lag() - live.delay(), whole: Boolean(live.core?.whole) }))");
    return { ...audio, ...held };
  }
  // Voice to what leaves the output stage, for the start that was recorded last.
  const delay = async (audio) => audio.latency + LIMITER_FRAMES + await evaluate("import('/live.js').then(({ live }) => live.ceilingLatency + live.ceilingPad)");
  const record = async (from, seconds, during) => {
    await seek(from);
    await sleep(300);
    await evaluate('__mix.clear(), true');
    await playing(true);
    if (during) await during();
    await sleep(seconds * 1000);
    await playing(false);
    await sleep(300);
    return take();
  };
  const exported = (sound) => sound.audio.map((v) => v * HEADROOM);
  const judge = (name, measure, gaps = 0, limit = LIMIT_PEAK_DB) => {
    results.measures[name] = measure;
    check(name, gaps === 0 && measure.peak_db <= limit, { ...measure, gaps });
  };

  const paw = [{ fx: 'paw:trim', id: 'push', params: { gain_db: 2 } }];
  const vibrance = async () => {
    const info = (await get(studio.base, '/api/tools?id=demo')).data;
    const answer = await post(studio.base, '/api/tools/edit', { id: 'demo', target: 'track:bass', base: info.channels['track:bass'].base, ops: [{ op: 'machine', machine: 'vibrance' }] });
    assert.equal(answer.status, 200, JSON.stringify(answer.data));
  };
  for (const [kind, fx, more] of [['no built-in tool', []], ['a built-in tool on a track', paw], ['Vibrance on a track, an older effect on the master', [], async () => {
    await vibrance();
    await write((song) => { song.master.fx = [{ fx: 'Gain', gain_db: 4 }]; });
  }]]) {
    await write((song) => { song.tracks.bass.fx = fx; delete song.master.low_end; });
    await more?.();
    const first = await render('studio');
    check(kind + ': the export ends in the core limiter', first.limiter.in === 'core', first.limiter);
    const audio = await open();
    check(kind + ': the mix runs outside the core, with the ceiling in the output stage', audio.rate === RATE && !audio.whole && audio.frames === 1192
      && audio.lag >= (1192 + LIMITER_FRAMES) / RATE && audio.lag < (1192 + 128 + LIMITER_FRAMES) / RATE, audio);
    const heard = await record(0, 6.5);
    judge(kind + ': Live is the export 6 dB down', compare(heard, heard.starts.at(-1), await delay(audio), exported(first), 0, 6), heard.gaps);
    const jumped = await record(0, SETTLE_S + 3.5, async () => { await sleep(1500); await seek(9); });
    judge(kind + ': after a jump', compare(jumped, jumped.starts.at(-1), await delay(audio), exported(first), 9 + SETTLE_S, 9 + SETTLE_S + 3), jumped.gaps);
  }

  await write((song) => { song.tracks.bass.fx = paw; delete song.tracks.bass.machines; delete song.master.fx; });

  // Every choice of low notes, picked in Studio while it plays.
  await press('#tab-master');
  await until("Boolean(document.querySelector('#master-low-end'))");
  for (const way of ['bass_apart', 'kick_whole', 'earlier']) {
    const audio = await open();
    await press('#tab-master');
    await until("Boolean(document.querySelector('#master-low-end'))");
    const changed = await record(0, 12, async () => {
      await sleep(2000);
      await evaluate("(() => { const e = document.querySelector('#master-low-end'); e.value = '" + way + "'; e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
    });
    for (let i = 0; JSON.parse(await readFile(file, 'utf8')).master.low_end !== way; i += 1) { assert.ok(i < 100, 'the choice was not saved'); await sleep(100); }
    results.measures[way + ': held'] = await evaluate("import('/live.js').then(({ live }) => ({ frames: live.ceilingLatency, sent: live.ceilingSent }))");
    const after = await delay(audio);
    const next = await render(way);
    const measure = compare(changed, changed.starts.at(-1), after, exported(next), 7, 11);
    // `earlier` is the older limiter in the export, which the core only comes near.
    if (way === 'earlier') results.measures[way + ': changed while playing'] = measure;
    else judge(way + ': changed while playing', measure, changed.gaps);
  }

  // A song of an earlier sound is not moved: no ceiling in Live, and the older limiter in the export.
  await write((song) => { song.sound = 2; delete song.master.low_end; });
  const old = await render('old');
  const before = await open();
  check('an older sound keeps the older limiter', old.limiter.in === undefined && before.frames === 0 && before.lag === LIMITER_FRAMES / RATE, { limiter: old.limiter, before });
  check('no errors on the page', !exceptions.length, exceptions);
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
assert.ok(results.checks.every((c) => c.ok), 'A check failed.');
