// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/playable.browser.mjs [evidence-dir]
// Drives the real Studio with real pointer and key events and records the
// Live mix output from its Web Audio graph. Checks that piano-roll edits on
// built-in synth tracks are heard without a render: audition on press, insert,
// repitch and velocity; edited notes in the transport in place of the stale
// render; edits during playback; loop; stop; cleanup; and that a track with
// effects keeps the render workflow. Uses an isolated profile and synthetic MIDI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, startStudio, tempDir, repoRoot } from './_harness.mjs';

const evidence = process.argv[2] || '';
const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const A4 = 69;
const RECORDER = 'class PawRecorder extends AudioWorkletProcessor {' +
  'constructor() { super(); this.size = 4096; this.buf = new Float32Array(this.size * 2); this.n = 0; this.at = 0; }' +
  'process(inputs) { const input = inputs[0] || []; const l = input[0]; const r = input[1] || l;' +
  'const frames = l ? l.length : 128; for (let i = 0; i < frames; i += 1) { if (this.n === 0) this.at = currentFrame + i;' +
  'this.buf[2 * this.n] = l ? l[i] : 0; this.buf[2 * this.n + 1] = r ? r[i] : 0; this.n += 1;' +
  'if (this.n === this.size) { this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]); this.buf = new Float32Array(this.size * 2); this.n = 0; } }' +
  'return true; } } registerProcessor("paw-recorder", PawRecorder);';

// Page helpers: the roll geometry as roll.js computes it, and the recorder.
const PAGE = String.raw`
window.__paw = {
  async setup(code) {
    const { live } = await import('/live.js');
    const { roll } = await import('/midi.js');
    this.live = live; this.roll = roll; this.marks = []; this.chunks = [];
    await live.ensure();
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    await live.ctx.audioWorklet.addModule(url);
    const rec = new AudioWorkletNode(live.ctx, 'paw-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit' });
    rec.port.onmessage = (event) => this.chunks.push(event.data);
    const sink = live.ctx.createGain();
    sink.gain.value = 0;
    live.out.connect(rec);
    rec.connect(sink);
    sink.connect(live.ctx.destination);
    const canvas = document.getElementById('roll');
    for (const type of ['pointerdown', 'pointerup', 'keydown']) {
      canvas.addEventListener(type, (event) => {
        const ctx = this.live.ctx;
        const out = ctx && typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : {};
        this.marks.push({ type, key: event.key || '', ctx: ctx ? ctx.currentTime : null, stamp: event.timeStamp, outCtx: out.contextTime, outPerf: out.performanceTime });
      }, true);
    }
    return { rate: live.ctx.sampleRate, baseLatency: live.ctx.baseLatency, outputLatency: live.ctx.outputLatency };
  },
  geo() {
    const canvas = document.getElementById('roll');
    const rect = canvas.getBoundingClientRect();
    const pitches = this.roll.model.notes.map((note) => note.pitch);
    let low = pitches.length ? Math.min(...pitches) - 3 : 48;
    let high = pitches.length ? Math.max(...pitches) + 3 : 72;
    if (high - low < 23) { const pad = Math.ceil((24 - (high - low)) / 2); low -= pad; high += pad; }
    low = Math.max(0, Math.min(127, low)); high = Math.max(0, Math.min(127, high));
    const rows = Math.max(1, high - low + 1);
    const zoom = this.roll.getZoom();
    return { left: rect.left, top: rect.top, rowH: rect.height / rows, pxPerBeat: zoom.pxPerBeat, first: zoom.scrollBeat, high };
  },
  at(beat, pitch) {
    const g = this.geo();
    return { x: g.left + (beat - g.first) * g.pxPerBeat + 3, y: g.top + (g.high - pitch + 0.5) * g.rowH };
  },
  now() { return this.live.ctx.currentTime; },
  take() {
    const chunks = this.chunks.splice(0);
    const total = chunks.reduce((sum, c) => sum + c.data.length, 0);
    const all = new Float32Array(total);
    let o = 0;
    for (const c of chunks) { all.set(c.data, o); o += c.data.length; }
    const bytes = new Uint8Array(all.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return { at: chunks.length ? chunks[0].at : 0, data: btoa(bin) };
  },
  async debug() {
    try { return (await import('/preview.js')).notePreview.debug(); } catch { return null; }
  },
};
true;
`;

function wav(path, frames, rate) {
  const n = frames.length / 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + n * 8, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(3, 20); header.writeUInt16LE(2, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 8, 28); header.writeUInt16LE(8, 32); header.writeUInt16LE(32, 34);
  header.write('data', 36); header.writeUInt32LE(n * 8, 40);
  return writeFile(path, Buffer.concat([header, Buffer.from(frames.buffer, frames.byteOffset, frames.byteLength)]));
}

// Recording helpers over interleaved stereo with a start frame.
const seg = (rec, t0, t1) => {
  const a = Math.max(0, Math.round(t0 * rec.rate) - rec.at);
  const b = Math.min(rec.data.length / 2, Math.round(t1 * rec.rate) - rec.at);
  const out = new Float32Array(Math.max(0, b - a));
  for (let i = a; i < b; i += 1) out[i - a] = (rec.data[2 * i] + rec.data[2 * i + 1]) / 2;
  return out;
};
const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
const db = (v) => (v > 0 ? 20 * Math.log10(v) : -200);
// Strongest frequency between lo and hi Hz (Hann-windowed DFT scan, 1 Hz then 0.05 Hz steps).
function pitchOf(x, rate, lo = 50, hi = 2000) {
  if (x.length < 256) return { hz: 0, level: -200 };
  const n = x.length;
  const w = new Float64Array(n);
  for (let i = 0; i < n; i += 1) w[i] = x[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)));
  const power = (hz) => {
    let re = 0; let im = 0;
    const k = (2 * Math.PI * hz) / rate;
    for (let i = 0; i < n; i += 1) { re += w[i] * Math.cos(k * i); im -= w[i] * Math.sin(k * i); }
    return Math.hypot(re, im);
  };
  let best = lo; let bestP = 0;
  for (let hz = lo; hz <= hi; hz += 1) { const p = power(hz); if (p > bestP) { bestP = p; best = hz; } }
  for (let hz = best - 1; hz <= best + 1; hz += 0.05) { const p = power(hz); if (p > bestP) { bestP = p; best = hz; } }
  return { hz: best, level: db((2 * bestP) / n / 0.5) };
}
const hzOf = (pitch) => 440 * 2 ** ((pitch - 69) / 12);
const cents = (hz, pitch) => 1200 * Math.log2(hz / hzOf(pitch));
// First frame at or after t0 whose level passes -60 dBFS.
function onset(rec, t0) {
  const a = Math.max(0, Math.round(t0 * rec.rate) - rec.at);
  for (let i = a; i < rec.data.length / 2; i += 1) {
    if (Math.abs(rec.data[2 * i]) > 1e-3 || Math.abs(rec.data[2 * i + 1]) > 1e-3) return (rec.at + i) / rec.rate;
  }
  return null;
}
// First time within 300 ms after t0 when a tone at hz rises above -30 dBFS
// (Hann-windowed 10 ms frames, 1 ms hops; reported at the frame start).
function toneOnset(rec, t0, hz) {
  const win = Math.round(rec.rate * 0.01);
  const hop = Math.round(rec.rate * 0.001);
  const k = (2 * Math.PI * hz) / rec.rate;
  const first = Math.max(0, Math.round(t0 * rec.rate) - rec.at);
  const last = Math.min(rec.data.length / 2 - win, first + Math.round(rec.rate * 0.3));
  for (let a = first; a <= last; a += hop) {
    let re = 0; let im = 0;
    for (let i = 0; i < win; i += 1) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1));
      const v = ((rec.data[2 * (a + i)] + rec.data[2 * (a + i) + 1]) / 2) * w;
      re += v * Math.cos(k * i); im -= v * Math.sin(k * i);
    }
    if (db((4 * Math.hypot(re, im)) / win) > -30) return (rec.at + a) / rec.rate;
  }
  return null;
}
function outputDelay(mark, ctxTime) {
  return mark && mark.outPerf && ctxTime !== null ? mark.outPerf + (ctxTime - mark.outCtx) * 1000 - mark.stamp : null;
}
function lastSound(rec, t0, t1) {
  let last = null;
  const a = Math.max(0, Math.round(t0 * rec.rate) - rec.at);
  const b = Math.min(rec.data.length / 2, Math.round(t1 * rec.rate) - rec.at);
  for (let i = a; i < b; i += 1) if (Math.abs(rec.data[2 * i]) > 1e-3 || Math.abs(rec.data[2 * i + 1]) > 1e-3) last = (rec.at + i) / rec.rate;
  return last;
}

async function hashDir(dir, out = {}, prefix = '') {
  if (!existsSync(dir)) return out;
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) await hashDir(join(dir, entry.name), out, prefix + entry.name + '/');
    else out[prefix + entry.name] = createHash('sha256').update(await readFile(join(dir, entry.name))).digest('hex');
  }
  return out;
}

const tmp = await tempDir('paw-playable-');
const dir = join(tmp, 'song');
const results = { checks: [], measures: {} };
const check = (name, ok, detail) => results.checks.push({ name, ok: Boolean(ok), detail });
if (evidence) await mkdir(evidence, { recursive: true });
let studio;
let browser;
try {
  await makeSong({ python: findPython(), root: dir, bars: 2, tracks: [
    { id: 'lead', engine: { type: 'synth', name: 'sine', preset: null, params: {} },
      notes: [{ beat: 0, dur: 1, pitch: A4, vel: 100, ch: 0, track: 0 }, { beat: 2, dur: 1, pitch: A4, vel: 100, ch: 0, track: 0 }] },
    { id: 'drums', engine: { type: 'synth', name: 'kit', preset: null, params: {} },
      notes: [{ beat: 1, dur: 0.25, pitch: 36, vel: 100, ch: 9, track: 0 }, { beat: 3, dur: 0.25, pitch: 36, vel: 100, ch: 9, track: 0 }] },
    { id: 'texture', engine: { type: 'synth', name: 'pad', preset: null, params: {} }, fx: [{ fx: 'Reverb', room_size: 0.5 }],
      notes: [{ beat: 4, dur: 2, pitch: 48, vel: 90, ch: 0, track: 0 }] },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const started = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (let i = 0; ; i += 1) {
    const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
    const job = jobs.find((item) => item.kind === 'render_song');
    if (job && job.status === 'done') break;
    if ((job && job.status === 'failed') || i > 300) throw new Error('Render failed: ' + JSON.stringify(job));
    await sleep(200);
  }
  const printed = await hashDir(join(dir, 'renders'));
  results.measures.printed_files = Object.keys(printed).length;
  const jobsBefore = ((await get(studio.base, '/api/jobs')).data.jobs || []).length;

  browser = spawn(exe, ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const exceptions = [];
  let paused = () => {};
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails);
      if (item.method === 'Fetch.requestPaused') paused(item.params, item.sessionId);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 30000);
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
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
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
    throw new Error(expression + ' timed out. Status: ' + await evaluate("document.querySelector('#status').textContent") + ' ' + JSON.stringify(exceptions));
  }
  const mouse = (type, x, y) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse' });
  const tap = async (pt) => { await mouse('mousePressed', pt.x, pt.y); await mouse('mouseReleased', pt.x, pt.y); };
  const key = (k, code, vk) => page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk }).then(() => page('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }));
  const at = async (beat, pitch) => evaluate("document.querySelector('#roll').scrollIntoView({ block: 'nearest' }); __paw.at(" + beat + ',' + pitch + ')');
  const now = () => evaluate('__paw.now()');
  const shot = async (name) => { if (evidence) await writeFile(join(evidence, name), Buffer.from((await page('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
  const selectTrack = async (id) => {
    await evaluate("(() => { const s = document.querySelector('#midi-track'); s.value = " + JSON.stringify(id) + "; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await until("document.querySelector('#notes-summary').textContent.startsWith(" + JSON.stringify(id + ' ·') + ')');
  };

  await until("document.querySelector('#midi-track option[value=lead]') && document.querySelector('#mode-live:enabled') && document.querySelector('#play:enabled')");
  await evaluate(PAGE);
  // The page needs a user gesture before audio starts: press Play and Pause once.
  const press = async (selector) => tap(await evaluate('(() => { const e = document.querySelector(' + JSON.stringify(selector) + "); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()"));
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'");
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Play'");
  const audio = await evaluate('__paw.setup(' + JSON.stringify(RECORDER) + ')');
  results.measures.context = audio;
  await selectTrack('lead');
  await evaluate("document.querySelector('#roll').scrollIntoView({ block: 'center' })");
  await sleep(300);
  await shot('studio-lead.png');
  results.measures.summary_lead = await evaluate("document.querySelector('#notes-summary').textContent");

  // 1. Insert a note by clicking an empty cell: it sounds at once at its pitch.
  await sleep(300);
  let t = await now();
  await tap(await at(1, 76));
  await sleep(900);
  const insertNotes = await evaluate('__paw.roll.getNotes()');
  const inserted = insertNotes.find((note) => note.beat === 1);
  const marks = await evaluate('__paw.marks.splice(0)');
  const up = marks.find((m) => m.type === 'pointerup');
  // 2. Press the inserted note again with the transport stopped, to time a warm audition.
  await sleep(400);
  const t2 = await now();
  await tap(await at(1, inserted ? inserted.pitch : 76));
  await sleep(700);
  const warm = (await evaluate('__paw.marks.splice(0)')).find((m) => m.type === 'pointerdown');
  // 3. Drag the first note up four semitones: each new row is heard while dragging.
  const t3 = await now();
  const from = await at(0.2, A4);
  await mouse('mousePressed', from.x, from.y);
  const g = await evaluate('__paw.geo()');
  for (let step = 1; step <= 4; step += 1) {
    await sleep(180);
    await mouse('mouseMoved', from.x, from.y - step * g.rowH);
  }
  await sleep(250);
  await mouse('mouseReleased', from.x, from.y - 4 * g.rowH);
  await sleep(600);
  const dragMarks = await evaluate('__paw.marks.splice(0)');
  // 4. Ten quick ArrowUp presses on the selected note, then let it ring out.
  const t4 = await now();
  for (let i = 0; i < 10; i += 1) await key('ArrowUp', 'ArrowUp', 38);
  const t4end = await now();
  await sleep(1200);
  const afterKeys = await evaluate('__paw.roll.getNotes()');
  const quickDebug = await evaluate('__paw.debug()');
  await evaluate('__paw.marks.splice(0)');
  let rec = await evaluate('__paw.take()');
  const editRec = { at: rec.at, rate: audio.rate, data: new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0)) };
  if (evidence) await wav(join(evidence, 'edit-gestures.wav'), editRec.data, audio.rate);

  const firstNote = afterKeys.find((note) => note.beat === 0);
  results.measures.notes_after_edits = afterKeys;
  const insertOnset = up ? onset(editRec, up.ctx) : null;
  const insertPitch = pitchOf(seg(editRec, (insertOnset || t) + 0.02, (insertOnset || t) + 0.22), audio.rate);
  results.measures.insert = { pitch: inserted?.pitch, hz: insertPitch.hz, level_dbfs: insertPitch.level, onset_ctx: insertOnset, gesture_ctx: up?.ctx,
    graph_latency_ms: insertOnset && up ? (insertOnset - up.ctx) * 1000 : null };
  check('inserting a note sounds it', inserted && insertOnset !== null && Math.abs(cents(insertPitch.hz, inserted.pitch)) < 10, results.measures.insert);
  const warmOnset = warm ? onset(editRec, warm.ctx) : null;
  const warmPerf = outputDelay(warm, warmOnset);
  const budget = (audio.baseLatency + audio.outputLatency) * 1000 + 20;
  results.measures.latency_idle = { event_to_output_ms: warmPerf, first_sample_ctx: warmOnset, event_ctx: warm?.ctx, base_latency_ms: audio.baseLatency * 1000, output_latency_ms: audio.outputLatency * 1000,
    budget_ms: budget, load: 'transport stopped, three-track song, headless Chrome on a 2 vCPU cloud Linux VM' };
  check('pressing a note reaches the output within the device latency plus 20 ms', warmPerf !== null && warmPerf > 0 && warmPerf < budget, results.measures.latency_idle);
  const heard = [];
  const downs = dragMarks.filter((m) => m.type === 'pointerdown');
  for (let step = 0; step <= 4; step += 1) {
    const c0 = (downs[0]?.ctx || t3) + 0.02 + step * 0.18;
    heard.push(Math.round(pitchOf(seg(editRec, c0 + 0.03, c0 + 0.15), audio.rate).hz * 10) / 10);
  }
  results.measures.drag_heard_hz = heard;
  check('dragging a note up is heard at each new pitch', [0, 1, 2, 3, 4].every((s) => Math.abs(cents(heard[s], A4 + s)) < 25), { heard, expected: [0, 1, 2, 3, 4].map((s) => hzOf(A4 + s)) });
  const keyTail = pitchOf(seg(editRec, t4end + 0.12, t4end + 0.4), audio.rate);
  const keyPeak = Math.max(...seg(editRec, t4, t4end + 1).map(Math.abs));
  results.measures.quick_keys = { final_pitch: firstNote?.pitch, heard_hz: keyTail.hz, peak: keyPeak, debug: quickDebug };
  check('ten quick repitches end on the last pitch, without stacking or clipping', firstNote && firstNote.pitch === A4 + 14 && Math.abs(cents(keyTail.hz, A4 + 14)) < 25 && keyPeak < 1, results.measures.quick_keys);

  // 5. Play the song in the Live mix: the edited lead must play its new notes, once.
  await until("document.querySelector('#status').textContent.includes('Notes saved')");
  results.measures.status_after_save = await evaluate("document.querySelector('#status').textContent");
  await shot('studio-after-edits.png');
  if (!(await evaluate("document.querySelector('#loop').checked"))) await evaluate("document.querySelector('#loop').click()");
  await evaluate('__paw.take()');
  const p0 = await now();
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'");
  const playMark = await now();
  await sleep(600);
  // 6. While it plays, delete the beat-2 note and insert one at beat 3 (bar 1, beat 4).
  const t6 = await now();
  const del = await at(2.2, A4);
  await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: del.x, y: del.y, button: 'right', buttons: 2, clickCount: 1 });
  await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: del.x, y: del.y, button: 'right', buttons: 0, clickCount: 1 });
  await tap(await at(3, 79));
  const loadMarks = await evaluate('__paw.marks.splice(0)');
  await sleep(4400);
  const loopDebug = await evaluate('__paw.debug()');
  const bounds = await evaluate('__paw.live.bounds');
  const voices = await evaluate('__paw.live.voices.map((v) => ({ id: v.id, preview: Boolean(v.preview) }))');
  const pauseAt = await now();
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Play'");
  await sleep(500);
  const stoppedDebug = await evaluate('__paw.debug()');
  rec = await evaluate('__paw.take()');
  const playRec = { at: rec.at, rate: audio.rate, data: new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0)) };
  if (evidence) await wav(join(evidence, 'transport.wav'), playRec.data, audio.rate);
  const start = onset(playRec, p0);
  results.measures.transport = { start_ctx: start, play_ctx: playMark };
  const leadNow = pitchOf(seg(playRec, start + 0.05, start + 0.45), audio.rate);
  const stale = pitchOf(seg(playRec, start + 0.05, start + 0.45), audio.rate, 430, 450);
  results.measures.transport.beat0 = { hz: leadNow.hz, level_dbfs: leadNow.level, stale_440_dbfs: stale.level, expected_pitch: A4 + 14 };
  check('play: the edited note plays at its new pitch and the stale render is silent', Math.abs(cents(leadNow.hz, A4 + 14)) < 10 && leadNow.level - stale.level > 40, results.measures.transport.beat0);
  const ins = pitchOf(seg(playRec, start + 1.55, start + 1.9), audio.rate, 300, 1200);
  const gone = rms(seg(playRec, start + 1.05, start + 1.45));
  const loadUp = loadMarks.filter((m) => m.type === 'pointerup').pop();
  const loadOnset = loadUp ? toneOnset(playRec, loadUp.ctx, hzOf(79)) : null;
  results.measures.latency_playing = { event_to_output_ms: outputDelay(loadUp, loadOnset), first_tone_ctx: loadOnset, event_ctx: loadUp?.ctx, budget_ms: budget,
    load: 'Live mix playing three tracks (two rendered, one live preview), same machine; onset by a 10 ms Hann tone detector, so a few ms late' };
  check('while the song plays, an inserted note is auditioned within the same budget', results.measures.latency_playing.event_to_output_ms !== null && results.measures.latency_playing.event_to_output_ms < budget + 10, results.measures.latency_playing);
  results.measures.transport.live_edit = { inserted_hz: ins.hz, inserted_level_dbfs: ins.level, deleted_window_rms_dbfs: db(gone), edit_ctx: t6 - start };
  check('play: an edit made while playing is heard, and a deleted note is not', Math.abs(cents(ins.hz, 79)) < 15 && db(gone) < -60, results.measures.transport.live_edit);
  const wrap = start + (bounds ? bounds.end - bounds.start : 4);
  const loopBeat0 = pitchOf(seg(playRec, wrap + 0.05, wrap + 0.45), audio.rate);
  results.measures.transport.loop = { hz: loopBeat0.hz, level_dbfs: loopBeat0.level, bounds };
  check('play: after the loop wraps, the edited notes play again', Math.abs(cents(loopBeat0.hz, A4 + 14)) < 10, results.measures.transport.loop);
  const tail = lastSound(playRec, pauseAt, pauseAt + 0.5);
  results.measures.transport.stop = { pause_ctx: pauseAt, last_sound_after_ms: tail ? (tail - pauseAt) * 1000 : 0, debug_after_stop: stoppedDebug };
  check('stop silences the preview and releases every voice', (!tail || tail - pauseAt < 0.12) && (!stoppedDebug || stoppedDebug.players.length === 0), results.measures.transport.stop);
  const leadVoices = voices.filter((v) => v.id === 'lead');
  results.measures.transport.voices = voices;
  results.measures.transport.debug_while_playing = loopDebug;
  check('play: the lead track has exactly one live voice, the preview', leadVoices.length === 1 && leadVoices[0].preview, voices);
  check('play: unedited and unsupported tracks still play their render', voices.some((v) => v.id === 'drums' && !v.preview) && voices.some((v) => v.id === 'texture' && !v.preview), voices);

  // 7. A synth track with effects keeps the render workflow: no audition.
  await selectTrack('texture');
  results.measures.summary_texture = await evaluate("document.querySelector('#notes-summary').textContent");
  await evaluate('__paw.take()');
  const t7 = await now();
  await tap(await at(1, 60));
  await sleep(800);
  rec = await evaluate('__paw.take()');
  const fxRec = { at: rec.at, rate: audio.rate, data: new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0)) };
  const fxLevel = db(rms(seg(fxRec, t7, t7 + 0.7)));
  await until("document.querySelector('#status').textContent.includes('Notes saved')");
  results.measures.unsupported = { level_dbfs: fxLevel, status: await evaluate("document.querySelector('#status').textContent") };
  check('a track with effects is not auditioned and still asks for a re-render', fxLevel < -90 && results.measures.unsupported.status.includes('Re-render to hear the change') && results.measures.summary_texture.includes('re-render (track effects)'), results.measures.unsupported);
  await shot('studio-texture.png');

  // 8. Session Undo reloads the song while the roll shows another track. The
  // first read-back of the edited lead fails once: the edit must survive,
  // the failure must be shown, and the retry must bring the edit back.
  await press('#session-undo');
  await until("document.querySelector('#status').textContent.startsWith('Undid')");
  await selectTrack('texture');
  const failed = [];
  paused = (params, sid) => {
    const fail = failed.length === 0;
    failed.push(params.request.url);
    // The retry is answered a little late so the flagged state can be seen.
    if (fail) void send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'ConnectionFailed' }, sid);
    else setTimeout(() => void send('Fetch.continueRequest', { requestId: params.requestId }, sid), 1200);
  };
  await page('Fetch.enable', { patterns: [{ urlPattern: '*/api/midi?*track=lead*', requestStage: 'Request' }] });
  // A reload leaves the playhead where Pause put it, and the listening window below counts from bar 1.
  await press('#stop');
  await evaluate('__paw.take()');
  const p9 = await now();
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'");
  await until("document.querySelector('#alert').textContent.includes('could not be read')", 30).catch(() => {});
  const flagged = await evaluate("document.querySelector('#alert').textContent");
  await evaluate("document.querySelector('#alert').scrollIntoView({ block: 'center' })");
  await shot('read-back-flagged.png');
  await until("document.querySelector('#status').textContent.includes('again')", 40).catch(() => {});
  const recovered = await evaluate("document.querySelector('#status').textContent");
  await shot('read-back-recovered.png');
  await sleep(4700);
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Play'");
  await page('Fetch.disable');
  rec = await evaluate('__paw.take()');
  const retryRec = { at: rec.at, rate: audio.rate, data: new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0)) };
  if (evidence) await wav(join(evidence, 'transient-read-retry.wav'), retryRec.data, audio.rate);
  const r0 = onset(retryRec, p9);
  const again = pitchOf(seg(retryRec, r0 + 4.05, r0 + 4.45), audio.rate);
  const staleAgain = pitchOf(seg(retryRec, r0 + 4.05, r0 + 4.45), audio.rate, 430, 450);
  results.measures.transient_read = { reads: failed.length, flagged, recovered, second_pass_hz: again.hz, second_pass_dbfs: again.level, stale_440_dbfs: staleAgain.level };
  check('a failed read-back keeps the edit, says so, and the retry plays the edited notes again', failed.length >= 2 && /could not be read/.test(flagged)
    && Math.abs(cents(again.hz, A4 + 14)) < 10 && again.level - staleAgain.level > 40, results.measures.transient_read);

  // 9. Nothing was printed or re-rendered.
  const after = await hashDir(join(dir, 'renders'));
  const jobsAfter = ((await get(studio.base, '/api/jobs')).data.jobs || []).length;
  check('rendered audio is untouched and no render started', JSON.stringify(after) === JSON.stringify(printed) && jobsAfter === jobsBefore, { jobsBefore, jobsAfter });
  check('no page exceptions', exceptions.length === 0, exceptions);
  await send('Browser.close');
} finally {
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, 'results.json'), JSON.stringify(results, null, 1));
  }
  if (browser && browser.exitCode === null) {
    await Promise.race([new Promise((resolve) => browser.once('exit', resolve)), sleep(1000)]);
    if (browser.exitCode === null) browser.kill();
  }
  await studio?.close();
  for (let i = 0; i < 10; i++) {
    try { await cleanup(tmp); break; } catch (error) { if (i === 9) throw error; await sleep(350); }
  }
}
for (const item of results.checks) console.log((item.ok ? 'ok   ' : 'FAIL ') + item.name + (item.ok ? '' : ' ' + JSON.stringify(item.detail)));
assert.ok(results.checks.length >= 15, 'Every check ran: ' + results.checks.length);
assert.ok(results.checks.every((item) => item.ok), 'Playable roll checks failed');
console.log('PASS piano-roll audition, live notes in the transport, edits while playing, loop, stop, unsupported track and untouched renders');
