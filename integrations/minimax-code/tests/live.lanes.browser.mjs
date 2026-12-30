// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/live.lanes.browser.mjs
// Drives the real Studio on a synthetic song whose tracks' tools run in workers
// ahead of the playhead, and records each track after its tools as the engine
// core puts it out. From bar 1 each must equal the export sample for sample. A
// knob turned while playing must be heard soon, without a jump, and end at the
// new setting. A jump must play at once, a track taken back to the audio thread
// to be listened to must return to its worker sounding as before, and a loop
// must sound as it does without workers, wrap after wrap.
// Uses an isolated profile; nothing is written to disk except the temporary song.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const RATE = 48000;
const IDS = ['drums', 'pad', 'lead', 'bass', 'air'];
const TURNED = -6;

const RECORDER = 'class PawRecorder extends AudioWorkletProcessor {' +
  'constructor() { super(); this.size = 4096; this.buf = new Float32Array(this.size * 2); this.n = 0; this.at = 0; }' +
  'process(inputs) { const input = inputs[0] || []; const l = input[0]; const r = input[1] || l;' +
  'const frames = l ? l.length : 128; this.now = this.now === undefined || currentFrame > this.now + 128 ? currentFrame : this.now + 128; for (let i = 0; i < frames; i += 1) { if (this.n === 0) this.at = this.now + i;' +
  'this.buf[2 * this.n] = l ? l[i] : 0; this.buf[2 * this.n + 1] = r ? r[i] : 0; this.n += 1;' +
  'if (this.n === this.size) { this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]); this.buf = new Float32Array(this.size * 2); this.n = 0; } }' +
  'return true; } } registerProcessor("paw-recorder", PawRecorder);';

// Records every track's output of the core node, notes each transport start and counts late workers.
const PAGE = String.raw`
window.__lanes = {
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
      core.node.connect(node, core.index.get(id), 0);
      node.connect(sink);
      this.rec[id] = rec;
    }
    this.starts = [];
    this.late = 0;
    const transport = core.transport.bind(core);
    core.transport = (at, offset, loop) => { this.starts.push({ at, offset }); transport(at, offset, loop); };
    const late = core.onLate;
    core.onLate = (seconds) => { this.late += seconds; late?.(seconds); };
    return { latency: core.layout.stem_latency };
  },
  clear() {
    for (const rec of Object.values(this.rec)) rec.chunks.length = 0;
    this.starts.length = 0;
    this.late = 0;
  },
  held() {
    const lanes = this.live.core.lanes;
    return lanes && lanes.working ? JSON.parse(lanes.held).sort() : [];
  },
  take(id) {
    const chunks = this.rec[id].chunks;
    const all = new Float32Array(chunks.reduce((sum, c) => sum + c.data.length, 0));
    let o = 0;
    for (const c of chunks) { all.set(c.data, o); o += c.data.length; }
    const bytes = new Uint8Array(all.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return { at: chunks.length ? chunks[0].at : 0, data: btoa(bin) };
  },
  // With Studio's own control, the one a knob on screen calls.
  async turn(value) {
    const { liveSet } = await import('/tools/store.js');
    liveSet('track:lead', 'ride', 'gain_db', value);
    return Math.round(this.live.ctx.currentTime * this.live.ctx.sampleRate);
  },
  // What Studio does once a change is saved: the song as it is now is loaded.
  async load(change) {
    const core = this.live.core;
    const song = JSON.parse(core.loaded);
    change(song.tracks);
    await core.load(song, []);
  },
  save(value) {
    return this.load((tracks) => {
      tracks.lead.fx[0].params = { gain_db: value };
    });
  },
};
true;
`;

// The export's core run again from the raw stems of the render: each track before its fader.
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
outputs, again = core_host.render(song, inputs, 0, receipt['frames'], kinds=('post',))
for (kind, name), audio in outputs.items():
    (out / (name + '.f32')).write_bytes(audio.tobytes())
print(json.dumps({'export': receipt['native']['outputs'], 'again': again['outputs']}))
`;

const tmp = await tempDir('paw-lanes-');
const dir = join(tmp, 'song');
const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
let studio;
let browser;
try {
  const kit = Array.from({ length: 32 }, (_, i) => ({ beat: i / 2, dur: 0.25, pitch: i % 4 === 0 ? 36 : 38, vel: 120, ch: 9, track: 0 }));
  const hold = (pitch) => [{ beat: 0, dur: 15.5, pitch, vel: 100, ch: 0, track: 0 }];
  await makeSong({ python: findPython(), root: dir, bars: 4, tracks: [
    { id: 'drums', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, notes: kit },
    { id: 'pad', engine: { type: 'synth', name: 'saw', preset: null, params: {} }, notes: hold(57) },
    { id: 'lead', engine: { type: 'synth', name: 'triangle', preset: null, params: {} }, notes: hold(69) },
    { id: 'bass', engine: { type: 'synth', name: 'square', preset: null, params: {} }, notes: hold(45) },
    // Without a tool, until one is added while it plays.
    { id: 'air', engine: { type: 'synth', name: 'saw', preset: null, params: {} }, notes: hold(64) },
  ] });
  const file = join(dir, 'song.json');
  const song = JSON.parse(await readFile(file, 'utf8'));
  song.tracks.pad.fx = [{ fx: 'paw:trim', id: 'duck', params: { gain_db: -9, duck_db: 15, threshold_db: -30, release_ms: 60 }, key: { track: 'drums' } }];
  song.tracks.lead.fx = [{ fx: 'paw:trim', id: 'ride', params: { gain_db: 0 } }];
  song.tracks.bass.fx = [{ fx: 'paw:comp', id: 'c', params: { threshold_db: -30, ratio: 3 } }, { fx: 'paw:drive', id: 'd' }];
  song.tracks.drums.fx = [{ fx: 'paw:eq', id: 'e', params: { bands: [{ id: 'a', type: 'highpass', hz: 60 }] } }];
  song.returns = { slap: { chain: [{ fx: 'paw:trim', id: 'r1', params: { gain_db: -2 } }], gain_db: -6 } };
  song.tracks.lead.sends = { slap: -6 };
  Object.assign(song.master, { ceiling_db: -3, limiter: 'true_peak', fx: [{ fx: 'paw:trim', id: 'push', params: { gain_db: 6 } }] });
  await writeFile(file, JSON.stringify(song, null, 2) + '\n');
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });

  const started = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (let i = 0; ; i += 1) {
    const job = ((await get(studio.base, '/api/jobs')).data.jobs || []).find((item) => item.kind === 'render_song');
    if (job && job.status === 'done') break;
    if ((job && job.status === 'failed') || i > 300) throw new Error('Render failed: ' + JSON.stringify(job));
    await sleep(200);
  }
  execFileSync(findPython(), ['-B', '-c', REFERENCE, join(repoRoot, 'Tools'), dir, tmp], { encoding: 'utf8' });
  const stems = {};
  for (const id of IDS) {
    const bytes = await readFile(join(tmp, id + '.f32'));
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
    throw new Error(expression + ' timed out. ' + JSON.stringify(exceptions));
  }
  const mouse = (type, x, y) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  const tap = async (pt) => { await mouse('mouseMoved', pt.x, pt.y); await mouse('mousePressed', pt.x, pt.y); await mouse('mouseReleased', pt.x, pt.y); };
  const press = async (selector) => tap(await evaluate('(() => { const e = document.querySelector(' + JSON.stringify(selector) + "); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()"));
  const seek = (seconds) => evaluate('import("/playback.js").then((p) => p.seek(' + seconds + '))');

  // Loads Studio, plays and pauses once, and records the tracks' outputs from then on.
  const open = async () => {
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    await sleep(500);
    await until("document.querySelector('#mode-live[aria-pressed=true]') && document.querySelector('#play:enabled')");
    await until("import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))");
    await sleep(1500);
    await evaluate("(() => { const loop = document.querySelector('#loop'); if (loop.checked) loop.click(); return true; })()");
    await press('#play');
    await until("document.querySelector('#play').textContent === 'Pause'");
    await press('#play');
    await until("document.querySelector('#play').textContent === 'Play'");
    await evaluate("import('/live.js').then(({ live }) => live.core.measuring.then(() => true))");
    await evaluate(PAGE);
    return evaluate('__lanes.setup(' + JSON.stringify(RECORDER) + ', ' + JSON.stringify(IDS) + ')');
  };
  const TOOLED = IDS.filter((id) => id !== 'air').sort();
  // The test song is light, so the workers are asked for by name; without that it needs none.
  const forced = await page('Page.addScriptToEvaluateOnNewDocument', { source: 'window.pawLanes = true;' });
  const audio = await open();
  const held = await evaluate('__lanes.held()');
  check('every track with a tool is run by a worker', held.join() === TOOLED.join(), held);

  const take = async () => {
    const out = { starts: await evaluate('__lanes.starts'), late: await evaluate('__lanes.late'), tracks: {} };
    for (const id of IDS) {
      const rec = await evaluate('__lanes.take(' + JSON.stringify(id) + ')');
      out.tracks[id] = { at: rec.at, data: new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0)) };
    }
    return out;
  };
  // Plays from 'from' seconds; 'during' runs while it plays.
  const pass = async (from, during) => {
    await seek(from);
    await sleep(300);
    await evaluate('__lanes.clear(), true');
    await press('#play');
    await during();
    await press('#play');
    await sleep(400);
    return take();
  };
  // The recorded frame and the export's at song frame 'at', for one channel.
  const sample = (recording, start, id, at, c) => recording.tracks[id].data[2 * (start.at - recording.tracks[id].at + audio.latency - start.offset + at) + c];
  // The worst difference from the export times 'gain' over song frames [from, to).
  const worst = (recording, start, id, from, to, gain = 1) => {
    let most = 0;
    for (let at = from; at < to; at += 1) {
      for (let c = 0; c < 2; c += 1) {
        const difference = Math.abs(sample(recording, start, id, at, c) - Math.fround(stems[id][2 * at + c] * gain));
        most = Math.max(most, Number.isNaN(difference) ? Infinity : difference);
      }
    }
    return most;
  };

  const first = await pass(0, () => sleep(3500));
  const bar1 = Object.fromEntries(IDS.map((id) => [id, worst(first, first.starts[0], id, 0, 3 * RATE)]));
  check('from bar 1 every track equals the export sample for sample', Object.values(bar1).every((value) => value === 0), bar1);
  check('no worker was late from bar 1', first.late === 0, first.late);

  let turnedAt = 0;
  const turned = await pass(0, async () => {
    await sleep(1500);
    turnedAt = await evaluate('__lanes.turn(' + TURNED + ')');
    await sleep(1000);
    await evaluate('__lanes.save(' + TURNED + ')');
    await sleep(2000);
  });
  const start = turned.starts[0];
  const turnFrame = turnedAt - start.at + start.offset;
  let heard = turnFrame - RATE;
  while (heard < turnFrame + RATE && worst(turned, start, 'lead', heard, heard + 1) < 1e-6) heard += 1;
  const gain = Math.pow(10, TURNED / 20);
  check('a knob turned while playing is heard within a quarter of a second', heard >= turnFrame && heard - turnFrame <= RATE / 4, { ms: (heard - turnFrame) / 48 });
  check('and ends at the new setting, also once saved', worst(turned, start, 'lead', turnFrame + RATE / 2, turnFrame + 2.5 * RATE, gain) < 1e-4,
    worst(turned, start, 'lead', turnFrame + RATE / 2, turnFrame + 2.5 * RATE, gain));
  const step = (value, from, to) => {
    let most = 0;
    for (let at = from + 1; at < to; at += 1) most = Math.max(most, Math.abs(value(at) - value(at - 1)));
    return most;
  };
  const got = step((at) => sample(turned, start, 'lead', at, 0), heard - 64, heard + RATE / 5);
  const usual = step((at) => stems.lead[2 * at], heard - 64, heard + RATE / 5);
  check('without a jump', got <= usual * 1.05, { got, usual });
  const others = Object.fromEntries(IDS.filter((id) => id !== 'lead').map((id) => [id, worst(turned, start, id, 0, turnFrame + 2 * RATE)]));
  check('the other tracks stay as they were', Object.values(others).every((value) => value < 1e-4), others);
  check('no worker was late while turning', turned.late === 0, turned.late);
  await evaluate('__lanes.save(0)');

  const jumped = await pass(0, async () => {
    await sleep(700);
    await seek(4);
    await sleep(1500);
  });
  const landed = jumped.starts.at(-1);
  const after = Object.fromEntries(IDS.map((id) => [id, worst(jumped, landed, id, landed.offset, landed.offset + RATE)]));
  check('a jump plays the new place from its first sample', Object.values(after).every((value) => value < 1e-3), after);
  check('no worker was late at the jump', jumped.late === 0, jumped.late);

  const again = await pass(0, async () => {
    await sleep(700);
    await evaluate('__lanes.live.start(4)');
    await sleep(1500);
  });
  const restarted = again.starts.at(-1);
  const anew = Object.fromEntries(IDS.map((id) => [id, worst(again, restarted, id, restarted.offset, restarted.offset + RATE)]));
  check('a start while the song plays takes no track away from what sounds', again.late === 0, again.late);
  check('and plays the new place from its first sample', again.starts.length === 2 && Object.values(anew).every((value) => value < 1e-3), anew);

  let released = null;
  let back = 0;
  const listened = await pass(0, async () => {
    await sleep(700);
    released = await evaluate("(__lanes.live.core.listen('lead', 'ride', true), __lanes.held())");
    await sleep(500);
    back = await evaluate("(__lanes.live.core.listen('lead', 'ride', false), Math.round(__lanes.live.ctx.currentTime * 48000))");
    await sleep(1500);
  });
  const returned = listened.starts[0];
  const backFrame = back - returned.at + returned.offset;
  check('a track listened to leaves its worker', released.join() === TOOLED.filter((id) => id !== 'lead').join(), released);
  check('and goes back to it sounding as before', (await evaluate('__lanes.held()')).length === TOOLED.length
    && worst(listened, returned, 'lead', backFrame + RATE / 4, backFrame + RATE) < 1e-4, worst(listened, returned, 'lead', backFrame + RATE / 4, backFrame + RATE));
  // What the chain changes is only there to hear if the track's own sound reaches it.
  const heardAlone = await pass(0, async () => {
    await sleep(700);
    back = await evaluate("(__lanes.live.core.listen('bass', null, true), Math.round(__lanes.live.ctx.currentTime * 48000))");
    await sleep(1200);
    await evaluate("__lanes.live.core.listen('bass', null, false)");
  });
  const alone = heardAlone.starts[0];
  const aloneFrom = back - alone.at + alone.offset + RATE / 2;
  let loudest = 0;
  for (let at = aloneFrom; at < aloneFrom + RATE / 4; at += 1) loudest = Math.max(loudest, Math.abs(sample(heardAlone, alone, 'bass', at, 0)));
  check('what a chain changes is heard while listening to it', loudest > 0.01, loudest);

  const keyed = await evaluate("(__lanes.live.core.lanes.release('drums', 'preview', true), __lanes.held())");
  await evaluate("__lanes.live.core.lanes.release('drums', 'preview', false)");
  check('a track keyed from a previewed one is heard from the audio thread with it', keyed.join() === ['bass', 'lead'].join(), keyed);

  const edited = await pass(0, async () => {
    await sleep(900);
    await evaluate("__lanes.load((tracks) => { tracks.air.fx = [{ fx: 'paw:trim', id: 'new', params: { gain_db: 0 } }]; })");
    await sleep(900);
    await evaluate("__lanes.load((tracks) => { tracks.lead.fx = []; })");
    await sleep(900);
  });
  // The samples that differ from the export. A tool with look-ahead is crossed over by the core in
  // under 20 ms, on the audio thread just as here; a track without its stem would stay silent.
  const differing = (recording, id, to) => {
    let n = 0;
    for (let at = 0; at < to; at += 1) if (!(Math.abs(sample(recording, recording.starts[0], id, at, 0) - stems[id][2 * at]) < 1e-4)) n += 1;
    return n;
  };
  const added = differing(edited, 'air', 2.5 * RATE);
  check('a tool added to a track that had none takes no longer than its cross-over', added < 960, added);
  const removed = differing(edited, 'lead', 2.5 * RATE);
  check('a track whose last tool is removed goes on sounding, in time', removed === 0, removed);
  await evaluate("__lanes.load((tracks) => { delete tracks.air.fx; tracks.lead.fx = [{ fx: 'paw:trim', id: 'ride', params: { gain_db: 0 } }]; })");

  // As Studio decides it for itself: a song the audio thread has room for stays on it.
  await page('Page.removeScriptToEvaluateOnNewDocument', { identifier: forced.identifier });
  await open();
  await until('__lanes.live.core.lanes.cost !== null');
  const cost = await evaluate('__lanes.live.core.lanes.cost');
  check('a light song is measured and stays on the audio thread', cost > 0 && cost < 0.5 && (await evaluate('__lanes.held()')).length === 0, { cost, held: await evaluate('__lanes.held()') });
  // The line is brought under the song, as a tool that costs much would carry the song over it.
  let crossed = [];
  const grown = await pass(0, async () => {
    await sleep(900);
    await evaluate("(__lanes.live.core.lanes.high = 0, __lanes.live.core.lanes.low = 0, true)");
    await evaluate("__lanes.load((tracks) => { tracks.air.fx = [{ fx: 'paw:trim', id: 'new', params: { gain_db: 0 } }]; })");
    await sleep(2500);
    crossed = await evaluate('__lanes.held()');
  });
  check('a song that crosses the line while it plays goes over to the workers', crossed.join() === [...IDS].sort().join(), crossed);
  const gapless = Object.fromEntries(IDS.map((id) => [id, differing(grown, id, 3 * RATE)]));
  check('and nothing is dropped or changed on the way', Object.entries(gapless).every(([id, n]) => (id === 'air' ? n < 960 : n === 0)) && grown.late === 0, { gapless, late: grown.late });
  await page('Page.addScriptToEvaluateOnNewDocument', { source: 'window.pawLanes = true;' });

  // One bar, whose end does not fall on a block. Saved after the render, which then holds the whole song.
  const saved = await post(studio.base, '/api/song/loop', { id: 'demo', loop: { enabled: true, start_bar: 1, end_bar: 2 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const looped = async () => {
    await evaluate("(() => { const loop = document.querySelector('#loop'); if (!loop.checked) loop.click(); return true; })()");
    // Six seconds of the loop from where the transport starts, however long Play takes to start it.
    return pass(2, () => until('__lanes.starts.length && __lanes.live.ctx.currentTime > __lanes.starts[0].at / 48000 + 6.3'));
  };
  // Opened again, so that neither recording meets the reload the save causes.
  await open();
  const withWorkers = await looped();
  await page('Page.addScriptToEvaluateOnNewDocument', { source: 'window.pawLanes = false;' });
  await open();
  check('without workers no track is run by one', (await evaluate('__lanes.held()')).length === 0, await evaluate('__lanes.held()'));
  const without = await looped();
  // The second and third pass of the loop, from each recording's own transport start. The first pass
  // differs: without workers a start is a jump, and a tool begins it having heard nothing.
  const loopDifference = Object.fromEntries(IDS.map((id) => {
    let most = 0;
    for (let at = 2 * RATE; at < 6 * RATE - 4096; at += 1) {
      for (let c = 0; c < 2; c += 1) {
        const a = sample(withWorkers, withWorkers.starts[0], id, withWorkers.starts[0].offset + at, c);
        const b = sample(without, without.starts[0], id, without.starts[0].offset + at, c);
        most = Math.max(most, Number.isNaN(a - b) ? Infinity : Math.abs(a - b));
      }
    }
    return [id, most];
  }));
  check('a loop sounds as without workers, wrap after wrap', Object.values(loopDifference).every((value) => value < 1e-4), loopDifference);
  check('no worker was late in the loop', withWorkers.late === 0, withWorkers.late);
  check('no page exceptions', !exceptions.length, exceptions);
} finally {
  browser?.kill();
  await studio?.close();
  await cleanup(tmp);
}
for (const item of checks) console.log((item.ok ? 'ok  ' : 'FAIL') + ' ' + item.name + (item.ok ? '' : ' ' + JSON.stringify(item.detail)));
console.log(JSON.stringify(Object.fromEntries(checks.map((item) => [item.name, item.detail]))));
assert.ok(checks.length && checks.every((item) => item.ok), 'A check failed.');
