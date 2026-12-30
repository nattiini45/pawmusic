// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/live.returns.browser.mjs
// Drives the real Studio on a synthetic song without built-in tools that sends to the three built-in
// returns, which Live runs as measured responses, and to one with a compressor, which it plays as the
// export prints it. It records what Live mixes before its output limiter during real playback, and compares it with
// the export sample by sample: from bar 1, after jumps, round a loop, and after fader, pan, mute, solo,
// send and return changes made while it plays. From bar 1 it also records what leaves the output
// limiter, which must be the export 6 dB down. Last, a looped render with a tool on a track: Live
// must take the levels it kept. Uses an isolated profile; nothing is written to disk
// except the temporary song.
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

const tmp = await tempDir('paw-returns-');
const dir = join(tmp, 'song');
const results = { checks: [], measures: {} };
const check = (name, ok, detail) => results.checks.push({ name, ok: Boolean(ok), detail });
let studio;
let browser;
try {
  const kit = Array.from({ length: 32 }, (_, i) => ({ beat: i, dur: 0.25, pitch: i % 2 === 0 ? 36 : 38, vel: 120, ch: 9, track: 0 }));
  const chord = [57, 60, 64].map((pitch) => ({ beat: 0, dur: 31.5, pitch, vel: 90, ch: 0, track: 0 }));
  const tune = Array.from({ length: 16 }, (_, i) => ({ beat: i * 2, dur: 0.5, pitch: 72 + [0, 4, 7, 2][i % 4], vel: 110, ch: 0, track: 0 }));
  await makeSong({ python: findPython(), root: dir, bars: 8, tracks: [
    { id: 'drums', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, notes: kit, gain_db: -8 },
    { id: 'pad', engine: { type: 'synth', name: 'saw', preset: null, params: {} }, notes: chord, gain_db: -14, pan: -0.4 },
    { id: 'lead', engine: { type: 'synth', name: 'triangle', preset: null, params: {} }, notes: tune, gain_db: -9, pan: 0.3 },
  ] });
  const file = join(dir, 'song.json');
  const song = JSON.parse(await readFile(file, 'utf8'));
  song.returns = { room: { chain: 'builtin:room', gain_db: 0 }, hall: { chain: 'builtin:hall', gain_db: -3 }, plate: { chain: 'builtin:plate', gain_db: -6 },
    glue: { chain: [{ fx: 'Compressor', threshold_db: -30, ratio: 4 }], gain_db: -9 } };
  song.tracks.drums.sends = { room: -8, glue: -6 };
  song.tracks.pad.sends = { hall: -6 };
  song.tracks.lead.sends = { plate: -6, hall: -10 };
  Object.assign(song.master, { gain_db: 0, ceiling_db: null });
  await writeFile(file, JSON.stringify(song, null, 2) + '\n');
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
    return wav(await readFile(join(dir, 'renders', tag, 'master.wav')));
  };
  const first = await render('studio');
  const receipt = JSON.parse(await readFile(join(dir, 'renders', 'studio', 'render_receipt.json'), 'utf8'));
  check('the song has no built-in tools and all four returns are heard in the export', !receipt.native && Object.keys(receipt.return_stats || {}).sort().join() === 'glue,hall,plate,room', receipt.return_stats);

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

  async function open(loop, core = true, after = false) {
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    await sleep(500);
    await until("document.querySelector('#mode-live[aria-pressed=true]') && document.querySelector('#play:enabled')");
    await until("import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))");
    await sleep(1500);
    if (!core) await evaluate("(() => { const send = window.fetch; window.fetch = (url, init) => (String(url).endsWith('/paw-core.wasm') ? Promise.resolve(new Response('', { status: 404 })) : send(url, init)); return true; })()");
    await evaluate("(() => { const box = document.querySelector('#loop'); if (box.checked !== " + loop + ') box.click(); return true; })()');
    await playing(true);
    await playing(false);
    await evaluate("import('/live.js').then(({ live }) => live.returnsReady?.() ?? true)");
    await evaluate(PAGE);
    const audio = await evaluate('__mix.setup(' + JSON.stringify(RECORDER) + ', ' + after + ')');
    await seek(0);
    await sleep(300);
    return audio;
  }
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
  const judge = (name, measure, gaps = 0) => {
    results.measures[name] = measure;
    check(name, gaps === 0 && measure.peak_db <= LIMIT_PEAK_DB, { ...measure, gaps });
  };

  const output = await open(false, true, true);
  const heard = await record(0, 6.5);
  judge('what leaves the output limiter is the export 6 dB down', compare(heard, heard.starts.at(-1), output.latency + LIMITER_FRAMES, first.map((v) => v * HEADROOM), 0, 6), heard.gaps);

  const audio = await open(false);
  check('the page runs at 48 kHz', audio.rate === RATE, audio);
  const kinds = await evaluate("import('/live.js').then(({ live }) => Object.fromEntries([...live.rack.buses].map(([name, bus]) => [name, bus.response ? 'response' : 'print'])))");
  check('reverbs are heard through their response, the compressor return as printed', JSON.stringify(Object.entries(kinds).sort()) === JSON.stringify([['glue', 'print'], ['hall', 'response'], ['plate', 'response'], ['room', 'response']]), kinds);
  const note = await evaluate("document.querySelector('#mode-note').textContent");
  check('the mode note says returns play and what stays out', /sends and returns/i.test(note) && /sidechain/i.test(note) && /master/i.test(note) && !/no sidechain or returns/i.test(note), note);

  const start = await record(0, 6.5);
  judge('from bar 1', compare(start, start.starts.at(-1), audio.latency, first, 0, 6), start.gaps);
  const mid = await record(6, SETTLE_S + 3.5);
  results.measures['just after a start at 6 s'] = compare(mid, mid.starts.at(-1), audio.latency, first, 6, 7);
  judge('started at 6 s', compare(mid, mid.starts.at(-1), audio.latency, first, 6 + SETTLE_S, 9 + SETTLE_S), mid.gaps);
  const jumped = await record(0, SETTLE_S + 3.5, async () => { await sleep(1500); await seek(9); });
  judge('after a jump to 9 s while playing', compare(jumped, jumped.starts.at(-1), audio.latency, first, 9 + SETTLE_S, 9 + SETTLE_S + 3), jumped.gaps);

  // Changes made while playing, heard at once and equal to an export of the changed song once the tails are through.
  await press('#view-mixer');
  await until("Boolean(document.querySelector('[aria-label=\"pad fader in decibels\"]'))");
  const changed = await record(0, 12, async () => {
    await sleep(2000);
    await slide('pad fader in decibels', -8);
    await slide('drums pan', 0.5);
    await slide('lead send to plate in decibels', 0);
    await slide('pad send to room in decibels', -4);
    await slide('hall return gain in decibels', -9);
  });
  await saved((s) => s.tracks.pad.gain_db === -8 && s.tracks.drums.pan === 0.5 && s.tracks.lead.sends.plate === 0 && s.tracks.pad.sends.room === -4 && s.returns.hall.gain_db === -9);
  const second = await render('changed');
  judge('after fader, pan, send and return changes', compare(changed, changed.starts.at(-1), audio.latency, second, 7, 11), changed.gaps);
  results.measures['unchanged export against changed Live'] = compare(changed, changed.starts.at(-1), audio.latency, first, 7, 11);

  const muted = await record(0, 12, async () => {
    await sleep(2000);
    await press('[title="Mute pad"]');
  });
  await saved((s) => s.tracks.pad.mute === true);
  const third = await render('muted');
  judge('after a mute', compare(muted, muted.starts.at(-1), audio.latency, third, 7, 11), muted.gaps);
  await press('[title="Mute pad"]');
  await saved((s) => s.tracks.pad.mute === false);
  const soloed = await record(0, 12, async () => {
    await sleep(2000);
    await press('[title="Solo lead"]');
  });
  await saved((s) => s.tracks.lead.solo === true);
  const fourth = await render('solo');
  judge('after a solo', compare(soloed, soloed.starts.at(-1), audio.latency, fourth, 7, 11), soloed.gaps);
  await press('[title="Solo lead"]');
  await saved((s) => s.tracks.lead.solo === false);

  // While the sound core has not arrived, every voice has its own strip and the sends are taken there.
  const bare = await open(false, false);
  const without = await record(0, 12, async () => {
    await sleep(2000);
    await press('#view-mixer');
    await until("Boolean(document.querySelector('[aria-label=\"lead send to plate in decibels\"]'))");
    await slide('lead send to plate in decibels', -12);
  });
  await saved((s) => s.tracks.lead.sends.plate === -12);
  const fifth = await render('bare');
  check('the second page runs without the sound core', bare.core === false && audio.core === true, { bare, audio });
  judge('without the sound core, after a send change', compare(without, without.starts.at(-1), 0, fifth, 7, 11), without.gaps);

  // A loop from the top: the export wraps the tail onto the start, which Live's second pass carries over.
  // No note reaches past the loop's end, whose dry sound only the export would wrap round.
  const looped = JSON.parse(await readFile(file, 'utf8'));
  looped.loop = { enabled: true, start_bar: 0, end_bar: 8, tail_wrap_s: 4 };
  await writeFile(file, JSON.stringify(looped, null, 2) + '\n');
  const round = await render('studio');
  const loopAudio = await open(true);
  const laps = await record(0, 23);
  judge('second pass of a loop', compare(laps, laps.starts.at(-1), loopAudio.latency, round, 1, 6, 1), laps.gaps);

  // A tool with an automatic level on one track, and a loop that ends before the notes do: the
  // values the render measured are the ones Live finds, so it plays what the export holds.
  const tooled = JSON.parse(await readFile(file, 'utf8'));
  tooled.tracks.lead.fx = [{ fx: 'paw:comp', id: 'comp', params: { threshold_db: -30, ratio: 4 } }];
  tooled.loop = { enabled: true, start_bar: 0, end_bar: 6, tail_wrap_s: 4 };
  await writeFile(file, JSON.stringify(tooled, null, 2) + '\n');
  const short = await render('studio');
  const toolAudio = await open(true);
  const levels = await evaluate("import('/live.js').then(({ live }) => live.core.measuring.then(() => live.core.levelsFrom))");
  check('Live finds the levels the looped render kept', levels === 'kept', { levels });
  // Compared up to the loop's end, past the four seconds the export wraps onto its start.
  const again = await record(0, 25);
  judge('second pass of a shorter loop, with a tool', compare(again, again.starts.at(-1), toolAudio.latency, short, 5, 12, 1), again.gaps);

  // A printed return follows what it was made of: the first send to one nothing fed, and a tool
  // edited on a track that feeds it.
  const fed = JSON.parse(await readFile(file, 'utf8'));
  fed.loop = { enabled: false, start_bar: 0, end_bar: null, tail_wrap_s: 2 };
  delete fed.tracks.drums.sends.glue;
  fed.tracks.drums.fx = [{ fx: 'paw:comp', id: 'snap', params: { threshold_db: -20, ratio: 4 } }];
  fed.tracks.lead.fx = [];
  await writeFile(file, JSON.stringify(fed, null, 2) + '\n');
  await render('studio');
  const idleAudio = await open(false);
  const awaited = await record(0, 11.5, async () => {
    await sleep(2000);
    await press('#view-mixer');
    await until("Boolean(document.querySelector('[aria-label=\"drums send to glue in decibels\"]'))");
    await slide('drums send to glue in decibels', -3);
  });
  await saved((s) => s.tracks.drums.sends.glue === -3);
  const sent = await render('sent');
  judge('after the first send to a printed return', compare(awaited, awaited.starts.at(-1), idleAudio.latency, sent, 9, 12), awaited.gaps);

  const printOf = () => evaluate("import('/live.js').then(({ live }) => live.rack.buses.get('glue')?.file || '')");
  const before = await printOf();
  const edited = await post(studio.base, '/api/track/fx', { id: 'demo', track: 'drums', fx: [{ fx: 'paw:comp', id: 'snap', params: { threshold_db: -45, ratio: 8 } }] });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  for (let i = 0; i < 150 && (await printOf()) === before; i += 1) await sleep(100);
  await sleep(1000);
  const squashed = await render('squashed');
  const tooledPrint = await record(0, 7);
  judge('after a tool edit on a track that feeds a printed return', compare(tooledPrint, tooledPrint.starts.at(-1), idleAudio.latency, squashed, 1, 6), tooledPrint.gaps);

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
assert.ok(results.checks.every((c) => c.ok), 'A check failed.');
