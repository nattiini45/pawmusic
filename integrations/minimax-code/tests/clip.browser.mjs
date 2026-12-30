// Run explicitly with Node 22+ and Chrome or Edge. Uses an isolated profile and a made-up voice.
// Drives the clip view with real pointer events and checks what was saved, what Live
// holds against what the export renders, one Undo per step, and a locked track.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const shots = process.env.CLIP_SHOTS;
const tmp = await tempDir('paw-clip-');
const dir = join(tmp, 'song');

// Three buzzy vowel-like notes at MIDI 57.3, 60 and 63.6 with short rests.
execFileSync(findPython(), ['-c', `
import sys, numpy as np, soundfile as sf
from pathlib import Path
sys.path.insert(0, sys.argv[2] + "/Tools")
import project
S = 48000
def sung(seconds, midi):
    t = np.arange(int(seconds * S)) / S
    hz = 440.0 * 2 ** ((midi - 69) / 12)
    x = sum(np.sin(2 * np.pi * hz * k * t) / k for k in range(1, 12))
    env = np.minimum(1.0, np.minimum(t / 0.02, (seconds - t) / 0.02))
    return (0.2 * x * env).astype(np.float32)
gap = np.zeros(int(0.1 * S), np.float32)
x = np.concatenate([sung(0.9, 57.3), gap, sung(0.9, 60.0), gap, sung(0.9, 63.6)])
root = Path(sys.argv[1])
project.init_song(root, bpm=120.0, bars=2)
sf.write(root / "stems" / "take.wav", np.stack([x, x], 1), S, subtype="FLOAT")
project.add_track(root, "Vocal", "stem", "stems/take.wav")
# A part in the roll for a harmony voice to sing: C4 then E4.
import midi_ops
midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats", "notes": [{"beat": 0, "dur": 2, "pitch": 60, "vel": 90}, {"beat": 2, "dur": 2, "pitch": 64, "vel": 90}]}, root / "midi" / "keys.mid")
project.add_track(root, track_id="Keys", kind="midi", source="midi/keys.mid", engine={"type": "synth", "name": "pluck", "preset": None, "params": {}})
`, dir, repoRoot]);
const LENGTH = 2.9;
const saved = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8')).tracks.Vocal;

// No word finder here: words come from typed lyrics, and nothing is downloaded.
process.env.PAWMUSIC_WORDS_HOME = join(tmp, 'words');

let studio;
let browser;
try {
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  async function renderSong() {
    const res = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    for (let i = 0; i < 300; i += 1) {
      const jobs = (await get(studio.base, '/api/jobs?id=demo')).data.jobs;
      const job = jobs.find((item) => item.id === res.data.job.id);
      if (job && job.status !== 'running') return assert.equal(job.status, 'done', JSON.stringify(job));
      await sleep(200);
    }
    throw new Error('The render did not finish.');
  }
  await renderSong();
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--autoplay-policy=no-user-gesture-required',
    '--disable-extensions', '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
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
  const viewport = (width, height, mobile = false) => page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  await viewport(1440, 1000);
  if (process.env.CLIP_THEME) await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: process.env.CLIP_THEME }] });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  async function evaluate(expression) {
    const res = await page('Runtime.evaluate', { expression, userGesture: true, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  async function until(check, label) {
    for (let i = 0; i < 250; i += 1) {
      if (await check()) return;
      await sleep(100);
    }
    throw new Error((label || String(check)) + ' timed out. ' + await evaluate('document.querySelector("#clip-view")?.innerText ?? document.body.innerText.slice(-800)') + JSON.stringify(exceptions));
  }
  const press = async (selector) => {
    const [x, y] = await evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    await mouse('mouseMoved', x, y, { buttons: 0 });
    await mouse('mousePressed', x, y);
    await mouse('mouseReleased', x, y);
  };
  const key = async (name, code) => {
    for (const type of ['keyDown', 'keyUp']) await page('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code });
  };
  const bubble = () => evaluate('document.querySelector("#clip-view .readout").textContent');
  const exists = (selector) => evaluate('Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
  const row = (name) => '#clip-view [data-row="' + name + '"]';
  // The song file can change before the prior Undo has finished refreshing Studio.
  // Click exactly once when history is ready. A disabled button would silently drop the next action.
  const undo = () => until(() => evaluate('(() => { const b = document.querySelector("#session-undo:enabled"); if (!b) return false; b.click(); return true; })()'), 'history ready for Undo');
  const idle = () => until(async () => !(await evaluate('document.querySelector("#clip-view").hasAttribute("aria-busy") || /Singing|Listening|Reading/.test(document.querySelector(".clip-note").textContent)')), 'idle');
  async function shot(name) {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    await evaluate('document.querySelector("#clip-view").scrollIntoView({ block: "start" }); window.scrollBy(0, -90)');
    await sleep(300);
    const { data } = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(shots, name + '.png'), Buffer.from(data, 'base64'));
  }
  async function geometry() {
    await evaluate('document.querySelector(".clip-canvas").scrollIntoView({ block: "center" })');
    return evaluate('(() => { const r = document.querySelector(".clip-canvas").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()');
  }
  const mouse = (type, x, y, extra = {}) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
  async function drag(from, to, holding) {
    await mouse('mouseMoved', ...from, { buttons: 0 });
    await mouse('mousePressed', ...from);
    for (let i = 1; i <= 8; i += 1) await mouse('mouseMoved', from[0] + ((to[0] - from[0]) * i) / 8, from[1] + ((to[1] - from[1]) * i) / 8);
    await holding?.();
    await mouse('mouseReleased', ...to);
  }
  // A menu is clicked where it stands: scrolling the page first would move the list from under the pointer.
  const pick = async (trigger, item) => {
    await press(trigger);
    await until(() => exists(item), item);
    await sleep(300);
    const [x, y] = await evaluate('(() => { const r = document.querySelector(' + JSON.stringify(item) + ').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    await mouse('mouseMoved', x, y, { buttons: 0 });
    await mouse('mousePressed', x, y);
    await mouse('mouseReleased', x, y);
  };
  async function doubleClick(at) {
    for (const clickCount of [1, 2]) {
      await mouse('mousePressed', ...at, { clickCount });
      await mouse('mouseReleased', ...at, { clickCount });
    }
  }
  const journal = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries;

  // Where the view draws a time and a level on the wave, as fit() lays it out.
  const pad = Math.max(0.05, LENGTH * 0.02);
  const at = (g, second, db) => {
    const pps = g.w / (LENGTH + 2 * pad);
    return [g.x + (second + pad) * pps, db === 'top' ? g.y + 18 : g.y + 18 + ((12 - db) / 60) * (g.h - 22)];
  };

  await until(() => evaluate('Boolean(document.querySelector("#open-clips") && !document.querySelector("#open-clips").hidden && document.querySelector(".lane canvas"))'));
  await evaluate('document.querySelector("#open-clips").click()');
  await until(() => exists(row('Fades')));
  // The view takes the work area over the arrangement and its note editor.
  assert.equal(await evaluate('getComputedStyle(document.querySelector("#workspace > .panel.center")).display'), 'none');
  await sleep(300);
  await shot('wave-before');

  // Drag the fade-in handle to 0.6 s: heard from the laid stem, saved as one step.
  let g = await geometry();
  let held = '';
  await drag(at(g, 0, 'top'), at(g, 0.6, 'top'), async () => { held = await bubble(); });
  await until(async () => (await saved()).clips?.[0].fade_in_s > 0, 'fade saved');
  const fade = (await saved()).clips[0].fade_in_s;
  assert.ok(Math.abs(fade - 0.6) < 0.02, 'fade in ' + fade);
  assert.match(held, /^Fade in 0\.\d\d s/, 'the value is shown where it is held');
  // The journal line is written just after the song is saved.
  await idle();
  assert.equal((await journal()).length, 1, 'one drag is one step');

  // Two points on the level line, then drag one down.
  g = await geometry();
  // The second is drawn before the first is saved, and must not replace it.
  await doubleClick(at(g, 1.2, 0));
  await doubleClick(at(g, 2.4, 0));
  await until(async () => (await journal()).length === 3, 'both points saved');
  await idle();
  assert.equal((await saved()).clips[0].level.length, 2, 'a quick second point keeps the first');
  g = await geometry();
  await drag(at(g, 2.4, 0), at(g, 2.4, -12));
  await until(async () => (await saved()).clips[0].level?.[1][1] < -6, 'point moved');
  await idle();
  const level = (await saved()).clips[0].level;
  assert.ok(Math.abs(level[1][1] + 12) < 0.6 && Math.abs(level[1][0] - 2.4) < 0.03, JSON.stringify(level));
  assert.equal((await journal()).length, 4);
  await shot('wave-after');

  // Live holds the same samples the export writes.
  async function laidAgainstExport() {
    await renderSong();
    return evaluate(`(async () => {
      const { live } = await import('/live.js');
      const { laidStem } = await import('/clip/live.js');
      await live.ensure();
      await live.load();
      const laid = laidStem('Vocal');
      const res = await fetch('/api/audio?id=demo&tag=studio&kind=raw&name=Vocal&fresh=1');
      const { floatWav } = await import('/clip/core.js');
      const file = floatWav(await res.arrayBuffer());
      let worst = 0;
      for (let c = 0; c < 2; c += 1) {
        const x = laid.getChannelData(c);
        for (let i = 0; i < x.length; i += 1) worst = Math.max(worst, Math.abs(x[i] - file[2 * i + c]));
      }
      return { worst, frames: laid.length, file: file.length / 2 };
    })()`);
  }
  const same = await laidAgainstExport();
  assert.equal(same.frames, same.file);
  assert.equal(same.worst, 0, 'Live against export, worst sample ' + same.worst);
  // The planted fake: the export of the recording without its edits is not what Live holds.
  const differs = await evaluate(`(async () => {
    const { laidStem } = await import('/clip/live.js');
    const res = await fetch('/api/audio?id=demo&tag=studio&kind=raw&name=Vocal');
    const { floatWav } = await import('/clip/core.js');
    const file = floatWav(await res.arrayBuffer());
    const x = laidStem('Vocal').getChannelData(0);
    let worst = 0;
    for (let i = 4800; i < x.length; i += 1) worst = Math.max(worst, Math.abs(x[i] - file[2 * (i - 4800)]));
    return worst;
  })()`);
  assert.ok(differs > 0.05, 'the planted fake passed');

  // A song too long to hold plays its stems in pieces: the edited track's pieces
  // are what the export writes too.
  const streamed = await evaluate(`(async () => {
    const { LIMITS } = await import('/state.js');
    const { live } = await import('/live.js');
    const { laidStem } = await import('/clip/live.js');
    const held = LIMITS.stream;
    LIMITS.stream = 0;
    live.buffers.clear();
    await live.load();
    const stem = live.buffers.get('Vocal');
    const res = await fetch('/api/audio?id=demo&tag=studio&kind=raw&name=Vocal&fresh=1');
    const { floatWav } = await import('/clip/core.js');
    const file = floatWav(await res.arrayBuffer());
    let worst = 0;
    for (let from = 0; from < stem.length; from += 30011) {
      const [left, right] = await stem.read(from, Math.min(30011, stem.length - from));
      for (let i = 0; i < left.length; i += 1) worst = Math.max(worst, Math.abs(left[i] - file[2 * (from + i)]), Math.abs(right[i] - file[2 * (from + i) + 1]));
    }
    const out = { stream: stem.stream === true, laid: laidStem('Vocal') === stem, worst };
    LIMITS.stream = held;
    live.buffers.clear();
    await live.load();
    return out;
  })()`);
  assert.deepEqual(streamed, { stream: true, laid: true, worst: 0 });

  // A render that lands during a drag must not have the unsaved drag measured: the
  // levels would be kept under the saved song's name.
  await evaluate(`import('/core-live.js').then(({ CoreMix }) => {
    const real = CoreMix.prototype.measure;
    window.__passes = 0;
    CoreMix.prototype.measure = function (...args) { window.__passes += 1; return real.apply(this, args); };
  })`);
  const relanded = () => evaluate("import('/live.js').then(async ({ live }) => { live.recheck(); await live.load(); return window.__passes; })");
  g = await geometry();
  let during;
  await drag(at(g, fade, 'top'), at(g, fade + 0.3, 'top'), async () => {
    await sleep(600);
    await evaluate('window.__passes = 0');
    during = await relanded();
  });
  await until(async () => (await saved()).clips[0].fade_in_s > fade + 0.2, 'longer fade saved');
  await idle();
  assert.equal(during, 0, 'an unsaved drag was measured');
  assert.ok(await relanded() > 0, 'nothing is measured after the drag');
  await undo();
  await until(async () => (await saved()).clips[0].fade_in_s === fade, 'the longer fade is undone');
  await sleep(1500);
  await idle();

  // One Undo takes back one step: the dragged point returns to 0 dB.
  await undo();
  await until(async () => Math.abs((await saved()).clips[0].level?.[1][1] ?? 99) < 0.6, 'undo');
  await sleep(1500);
  await idle();

  const keepLaid = () => evaluate("import('/clip/live.js').then(({ laidStem }) => { window.__laid = laidStem('Vocal').getChannelData(0).slice(); })");
  const changed = () => evaluate("import('/clip/live.js').then(({ laidStem }) => { const x = laidStem('Vocal').getChannelData(0); let worst = 0; for (let i = 0; i < x.length; i += 1) worst = Math.max(worst, Math.abs(x[i] - (window.__laid[i] || 0))); return worst; })");
  async function liveMatches(what, least = 0.01) {
    assert.ok((await changed()) > least, what + ' is not in Live');
    const out = await laidAgainstExport();
    assert.deepEqual([out.frames, out.worst], [out.file, 0], what + ', Live against export');
    await keepLaid();
  }

  // What the clips were laid from can change with no clip touched: a new recording, or a plug-in
  // printed into the stem.
  const retrack = async (change) => {
    execFileSync(findPython(), ['-c', `
import sys, json, soundfile as sf
sys.path.insert(0, sys.argv[2] + "/Tools")
import project
root = sys.argv[1]
x, rate = sf.read(root + "/stems/take.wav", dtype="float32")
sf.write(root + "/stems/quiet.wav", x * 0.5, rate, subtype="FLOAT")
song = project.load_song(root)
song["tracks"]["Vocal"].update(json.loads(sys.argv[3]))
project.save_song(root, song)
`, dir, repoRoot, JSON.stringify(change)]);
    await renderSong();
    // The page may be loading the new render, which makes it put this reload off, so it is asked again.
    await until(() => evaluate("Promise.all([import('/song.js'), import('/state.js')]).then(async ([{ loadSong }, { state }]) => { await loadSong('demo', { inPlace: true }); const t = state.song?.song.tracks.Vocal; return Boolean(t) && Object.entries(" + JSON.stringify(change) + ").every(([k, v]) => JSON.stringify(t[k]) === JSON.stringify(v)); })"), 'the page has the changed track');
  };
  const heardAgainstExport = () => evaluate(`(async () => {
    const { live } = await import('/live.js');
    await live.load();
    const heard = live.buffers.get('Vocal');
    const res = await fetch('/api/audio?id=demo&tag=studio&kind=raw&name=Vocal&fresh=1');
    const { floatWav } = await import('/clip/core.js');
    const file = floatWav(await res.arrayBuffer());
    let worst = 0;
    for (let c = 0; c < 2; c += 1) {
      const x = heard.getChannelData(c);
      for (let i = 0; i < x.length; i += 1) worst = Math.max(worst, Math.abs(x[i] - file[2 * i + c]));
    }
    return worst;
  })()`);
  for (const [what, change] of [['a new recording', { source: 'stems/quiet.wav' }], ['a plug-in printed into the stem', { fx: [{ fx: 'Gain', gain_db: -12 }] }]]) {
    await retrack(change);
    assert.equal(await heardAgainstExport(), 0, 'Live against export after ' + what);
  }
  await retrack({ source: 'stems/take.wav', fx: [] });
  assert.equal(await heardAgainstExport(), 0, 'Live against export with the track as it was');
  await keepLaid();

  // Words: finding them asks for the size first, typed lyrics need no download.
  const words = async () => (await saved()).clips[0].words ?? [];
  const button = async (label) => {
    await until(() => evaluate('[...document.querySelectorAll("#clip-view button")].some((b) => b.textContent.trim() === ' + JSON.stringify(label) + ')'), label);
    await evaluate('[...document.querySelectorAll("#clip-view button")].find((b) => b.textContent.trim() === ' + JSON.stringify(label) + ').setAttribute("data-press", "1")');
    await press('#clip-view button[data-press]');
    await evaluate('document.querySelector("#clip-view button[data-press]")?.removeAttribute("data-press")');
  };
  const warned = () => evaluate('[...document.querySelectorAll(' + JSON.stringify(row('Words') + ' .clip-meta') + ')].map((p) => p.textContent).find((t) => t.startsWith("It can mishear")) ?? ""');
  const choose = async (label, value) => {
    await pick(row('Words') + ' button[aria-label="' + label + '"]', row('Words') + ' ui-menu-item[value="' + value + '"]');
    await sleep(300);
  };
  // Every choice says how often to expect a wrong word; only the poor ones ask for the lyrics.
  await until(async () => /1 in 12 sung English words.*1 in 3 wrong words/.test(await warned()), 'what to expect before a language is chosen');
  assert.doesNotMatch(await warned(), /Paste the lyrics/);
  await choose('Language sung', 'de');
  assert.match(await warned(), /4 in 10 sung German words.*More accurate/);
  await choose('Word finder', 'accurate');
  assert.match(await warned(), /1 in 3 sung German words.*to be sure/);
  await choose('Language sung', 'fr');
  assert.match(await warned(), /1 in 12 sung French words.*1 in 6 wrong words/);
  assert.doesNotMatch(await warned(), /Paste the lyrics/, 'the more accurate model is fine in French');
  await choose('Word finder', 'standard');
  assert.match(await warned(), /sung French words.*Paste the lyrics/);
  await choose('Language sung', 'auto');
  await button('Find words');
  await until(() => exists(row('Words') + ' .banner'), 'the size is asked');
  assert.match(await evaluate('document.querySelector(' + JSON.stringify(row('Words') + ' .banner') + ').textContent'), /download of 200 MB.*not sent anywhere/);
  await shot('words-ask');
  await button('Not now');
  assert.ok(!existsSync(join(tmp, 'words')), 'something was downloaded before the yes');
  await button('Type lyrics');
  await press(row('Words') + ' textarea');
  await page('Input.insertText', { text: 'low mid high' });
  await keepLaid();
  await button('Put them on the take');
  await until(async () => (await words()).length === 3, 'lyrics placed');
  await until(() => evaluate('document.querySelector(' + JSON.stringify(row('Words') + ' .clip-meta') + ').textContent.includes("placed by the sung notes")'), 'the row says how');
  await idle();
  const placed = await words();
  assert.deepEqual(placed.map((w) => [w.text, w.unsure]), [['low', true], ['mid', true], ['high', true]]);
  assert.ok(Math.abs(placed[1].a - 1.0) < 0.08 && Math.abs(placed[1].b - 1.9) < 0.08, JSON.stringify(placed));
  // Click the second word above the wave, then take it down with its own slider.
  g = await geometry();
  const lane = g.y + 30;
  const across = (second) => at(g, second, 0)[0];
  const wordSteps = (await journal()).length;
  await mouse('mouseMoved', across(1.45), lane, { buttons: 0 });
  await mouse('mousePressed', across(1.45), lane);
  await mouse('mouseReleased', across(1.45), lane);
  await until(async () => (await evaluate('document.querySelector("#clip-view .clip-text")?.value')) === 'mid', 'the word is chosen');
  await sleep(300);
  assert.equal((await journal()).length, wordSteps, 'choosing a word changed something');
  await evaluate('document.querySelector(' + JSON.stringify(row('Words') + ' .clip-word ui-slider input') + ').focus()');
  await key('Home', 36);
  await until(async () => (await words())[1].db === -24, 'word level');
  await idle();
  await liveMatches('a word level');
  for (const [effect, amount, name] of [['echo', 0.5, 'an echo on a word'], ['harmony', 2, 'a harmony on a word'], ['reverb', 0.5, 'a reverb on a word'],
    ['reverse', 0.6, 'a reverse reverb into a word'], ['drive', 0.5, 'drive on a word'], ['double', 0.7, 'a double on a word'], ['pitch', 2, 'a new pitch for a word']]) {
    await press(row('Words') + ' button[aria-label="Add an effect to the word"]');
    await until(() => exists(row('Words') + ' ui-menu-item[value="' + effect + '"]'), 'effect menu');
    await sleep(300);
    // Clicked where it stands: scrolling the page first would move the list from under the pointer.
    const [mx, my] = await evaluate('(() => { const r = document.querySelector(' + JSON.stringify(row('Words') + ' ui-menu-item[value="' + effect + '"]') + ').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    await mouse('mouseMoved', mx, my, { buttons: 0 });
    await mouse('mousePressed', mx, my);
    await mouse('mouseReleased', mx, my);
    await until(async () => (await words())[1].fx?.[effect] === amount, name);
    await idle();
    await liveMatches(name, effect === 'drive' ? 0.005 : 0.01);
  }
  await shot('words');
  // The chosen word's end is dragged on the picture; only that edge moves.
  g = await geometry();
  const end = (await words())[1].b;
  // The edge is where the pointer says it is.
  const zone = [];
  for (let px = across(end) - 24; px < across(end) + 24; px += 2) {
    await mouse('mouseMoved', px, g.y + 30, { buttons: 0 });
    if ((await evaluate('document.querySelector(".clip-canvas").style.cursor')) === 'col-resize') zone.push(px);
  }
  assert.ok(zone.length, 'the chosen word\u2019s end cannot be taken hold of');
  const grip = (zone[0] + zone.at(-1)) / 2;
  await drag([grip, g.y + 30], [grip - (across(end) - across(end - 0.25)), g.y + 30]);
  await until(async () => (await words())[1].b < end - 0.2, 'word edge');
  await idle();
  const edged = await words();
  assert.ok(Math.abs(edged[1].b - (end - 0.25)) < 0.03 && edged[1].a === placed[1].a && edged[2].a === placed[2].a, JSON.stringify(edged));
  assert.equal(edged[1].unsure, undefined, 'a word set by hand is still marked');
  // An agent takes the words away again; the view and Live follow.
  await keepLaid();
  const read = (await get(studio.base, '/api/clip?id=demo&track=Vocal')).data;
  assert.equal((await post(studio.base, '/api/clip/edit', { id: 'demo', track: 'Vocal', base: read.base, ops: [{ op: 'words', clip: 'c1', words: [] }] })).status, 200);
  await until(() => evaluate('!document.querySelector("#clip-view .clip-text") && document.querySelector(' + JSON.stringify(row('Words') + ' .clip-meta') + ').textContent === "None on this clip yet"'), 'the words are gone');
  await idle();
  await liveMatches('words taken away');

  // Notes: drag the second note up to 62.
  await press('#clip-view ui-segmented-control-item[value="notes"]');
  await until(() => exists(row('Correction')), 'notes tab');
  await idle();
  await sleep(300);
  await shot('notes-before');
  g = await geometry();
  const notePad = Math.max(0.05, LENGTH * 0.02);
  const pps = (g.w - 40) / (LENGTH + 2 * notePad);
  const high = (g.h - 14) / (69 - 53 + 1);
  const picture = g.h;
  const noteAt = (second, pitch) => [g.x + 40 + (second + notePad) * pps, g.y + 14 + (69 - pitch) * high + high / 2];
  // A narrower window shows the same stretch of time: the last note's end stays on the picture.
  await viewport(760, 1000);
  await sleep(500);
  const small = await geometry();
  const smallHigh = (small.h - 14) / (69 - 53 + 1);
  await mouse('mouseMoved', small.x + 40 + (2.88 + notePad) * ((small.w - 40) / (LENGTH + 2 * notePad)), small.y + 14 + (69 - 63.6) * smallHigh + smallHigh / 2, { buttons: 0 });
  await sleep(200);
  assert.match(await bubble(), /^Ends 2\.9/, 'the end of the take left the picture');
  await viewport(1440, 1000);
  await sleep(500);
  g = await geometry();
  await keepLaid();
  await drag(noteAt(1.45, 60), noteAt(1.45, 62));
  await until(async () => (await saved()).clips[0].notes?.[1].to === 62, 'note moved');
  await idle();
  await liveMatches('a moved note');

  // The chosen note has its own handles: pull vibrato down. Choosing it moved nothing.
  g = await geometry();
  assert.equal(g.h, picture, 'the picture changed height under the pointer');
  const [vx, vy] = noteAt(1.45, 62);
  await drag([vx, vy - high / 2 - 13], [vx, vy - high / 2 - 13 + 40]);
  await until(async () => (await saved()).clips[0].notes?.[1].vibrato === 0.5, 'vibrato handle');
  await idle();

  // Correction on: moderate, not the hardest, and in the song's key.
  await press(row('Correction') + ' .tg.power > button');
  await until(async () => (await saved()).clips[0].tune?.amount === 0.8, 'correction on');
  assert.equal((await saved()).clips[0].tune.speed_ms, 80);
  await idle();
  await evaluate('document.querySelector(' + JSON.stringify(row('Correction') + ' ui-slider input') + ').focus()');
  await key('End', 35);
  await until(async () => (await saved()).clips[0].tune?.amount === 1, 'amount');
  await idle();
  await liveMatches('correction');
  // The key the take sounds like is one press away from the song's.
  const use = row('Correction') + ' button[aria-label^="This take sounds like"]';
  assert.ok(await exists(use), 'the sounding key is offered');
  await press(use);
  await until(async () => (await saved()).clips[0].tune?.scale === 'minor', 'use the key');
  await idle();
  await shot('notes-after');

  // Suggest says what it measured before anything is kept.
  await press('#clip-view .ch-foot button.pill');
  await until(() => exists('#clip-view .clip-suggestion'), 'suggestion');
  assert.match(await evaluate('document.querySelector("#clip-view .clip-suggestion p").textContent'), /cents from/);

  // A harmony voice, then dragged to another interval on the picture.
  await keepLaid();
  await press(row('Voices') + ' ui-menu-trigger button');
  await until(() => exists('ui-menu-item[value="2"]'), 'voice menu');
  await press('ui-menu-item[value="2"]');
  await until(async () => (await saved()).clips[0].harmonies?.length === 1, 'harmony voice');
  await idle();
  await liveMatches('a harmony voice');
  await shot('harmony');
  g = await geometry();
  const third = await evaluate("import('/api.js').then(({ getJson }) => getJson('/api/clip?id=demo&track=Vocal&notes=curves')).then((d) => { const s = d.sung.c1.sings; const i = s.t.findIndex((t) => t >= 2.4); return s.harmonies[0][i]; })");
  await drag(noteAt(2.4, third), noteAt(2.4, third + 3.4));
  await until(async () => (await saved()).clips[0].harmonies[0].steps === 4, 'voice dragged up a fifth');
  await idle();
  await liveMatches('a dragged voice');

  // A split alone is heard nowhere: Live lays both halves and holds the same samples.
  await keepLaid();
  await evaluate("import('/clip/live.js').then(({ laidStem }) => { window.__stem = laidStem('Vocal'); })");
  const uncut = (await get(studio.base, '/api/clip?id=demo&track=Vocal')).data;
  assert.equal((await post(studio.base, '/api/clip/edit', { id: 'demo', track: 'Vocal', base: uncut.base, ops: [{ op: 'split', clip: 'c1', at_s: 1.2345 }] })).status, 200);
  await until(() => evaluate("import('/clip/live.js').then(({ laidStem }) => laidStem('Vocal') !== window.__stem)"), 'the halves are laid');
  await idle();
  assert.equal(await changed(), 0, 'the split changed what Live plays');
  const cut = await laidAgainstExport();
  assert.deepEqual([cut.frames, cut.worst], [cut.file, 0], 'the two halves, Live against export');
  assert.equal((await post(studio.base, '/api/undo', { id: 'demo' })).status, 200);
  await until(async () => (await saved()).clips.length === 1, 'the split is undone');
  await until(() => evaluate('!document.querySelector("#clip-view button[aria-label^=\'Clip c\']")'), 'one clip again');
  await idle();
  await keepLaid();

  // A pitch line and a stretch line drawn over time.
  await press('#clip-view ui-segmented-control-item[value="pitch"]');
  g = await geometry();
  const mid = g.y + 14 + (g.h - 14) / 2;
  const timeX = (second) => g.x + 40 + (second + notePad) * pps;
  await doubleClick([timeX(2.0), mid]);
  await until(async () => (await saved()).clips[0].pitch_line?.length === 1, 'pitch point');
  await idle();
  await doubleClick([timeX(2.6), mid - high * 2]);
  await until(async () => (await saved()).clips[0].pitch_line?.length === 2, 'second pitch point');
  await idle();
  const line = (await saved()).clips[0].pitch_line;
  assert.ok(Math.abs(line[0][1]) < 0.2 && Math.abs(line[1][1] - 2) < 0.2, JSON.stringify(line));
  await liveMatches('the pitch line');
  await shot('pitch-line');
  await press('#clip-view ui-segmented-control-item[value="stretch"]');
  g = await geometry();
  await doubleClick([timeX(2.2), g.y + 14 + (g.h - 14) / 2 - g.h * 0.3 * 0.32]);
  await until(async () => (await saved()).clips[0].stretch_line?.length === 1, 'stretch point');
  await idle();
  await liveMatches('the stretch line');
  await press('#clip-view ui-segmented-control-item[value="notes"][aria-label], #clip-view .clip-head ui-segmented-control:nth-of-type(2) ui-segmented-control-item[value="notes"]');

  // Numbers live in All controls.
  assert.ok(!(await exists('#clip-view .all-block')), 'numbers showed before All controls');
  await press('#clip-view .ch-foot button[aria-pressed]');
  await until(() => exists(row('Correction') + ' input[aria-label^="Speed"]'), 'all controls');
  await shot('all-controls');
  // A voice that sings the roll's notes, with its own timing and formant.
  await press(row('Voices') + ' button[aria-label="Remove voice 1"]');
  await until(async () => !(await saved()).clips[0].harmonies?.length, 'voice removed');
  await idle();
  await keepLaid();
  await pick(row('Voices') + ' button[aria-label="Add a voice"]', row('Voices') + ' ui-menu-item[value="track:Keys"]');
  await until(async () => (await saved()).clips[0].harmonies?.[0].from_track === 'Keys', 'roll voice');
  await idle();
  await liveMatches('a voice singing the roll');
  const type = async (label, value) => {
    const input = row('Voices') + ' input[aria-label="' + label + '"]';
    await until(() => exists(input), label);
    await evaluate('(() => { const el = document.querySelector(' + JSON.stringify(input) + '); el.scrollIntoView({ block: "center" }); el.focus(); el.select(); })()');
    await page('Input.insertText', { text: String(value) });
    await key('Enter', 13);
  };
  await type('Voice 1 timing (ms)', 120);
  await until(async () => (await saved()).clips[0].harmonies[0].delay_ms === 120, 'voice timing');
  await idle();
  await liveMatches('a voice’s timing');
  await type('Voice 1 formant (st)', 3);
  await until(async () => (await saved()).clips[0].harmonies[0].formant === 3, 'voice formant');
  await idle();
  await liveMatches('a voice’s formant');
  // Pan first: at the lowest level a change of pan is too quiet to tell.
  for (const [name, field, goal] of [['Pan 1', 'pan', -1], ['Level 1', 'level_db', -36]]) {
    await evaluate('document.querySelector(' + JSON.stringify(row('Voices') + ' ui-slider input[aria-label="' + name + '"], ' + row('Voices') + ' ui-slider-thumb[aria-label="' + name + '"] input') + ').focus()');
    await key('Home', 36);
    await until(async () => (await saved()).clips[0].harmonies[0][field] === goal, name);
    await idle();
    await liveMatches(name);
  }

  // Lock the track: the values stay readable, nothing can be moved.
  const locked = await post(studio.base, '/api/track/lock', { id: 'demo', track: 'Vocal', locked: true });
  assert.equal(locked.status, 200, JSON.stringify(locked.data));
  await until(() => exists(row('Correction') + ' ui-slider[read-only]'), 'lock shown');
  const before = JSON.stringify(await saved());
  await evaluate('window.scrollTo(0, 0)');
  g = await geometry();
  await drag(noteAt(0.45, 57), noteAt(0.45, 61));
  await sleep(1000);
  assert.equal(JSON.stringify(await saved()), before, 'a locked track was changed');
  await post(studio.base, '/api/track/lock', { id: 'demo', track: 'Vocal', locked: false });
  await until(async () => !(await exists(row('Correction') + ' ui-slider[read-only]')), 'unlock shown');
  await press('#clip-view .ch-foot button[aria-pressed]');

  // A narrow screen.
  await viewport(390, 844, true);
  await sleep(800);
  await shot('phone-notes');
  await press('#clip-view ui-segmented-control-item[value="wave"]');
  await sleep(600);
  await shot('phone-wave');
  const overflow = await evaluate('(() => { const v = document.querySelector("#clip-view"); return v.scrollWidth - v.clientWidth; })()');
  assert.ok(overflow <= 1, 'the view is wider than a phone by ' + overflow);
  // The way back brings the arrangement up again.
  await press('#clip-view .clip-back');
  assert.notEqual(await evaluate('getComputedStyle(document.querySelector("#workspace > .panel.center")).display'), 'none');
  // Opened on a phone the clip is a full-height sheet, so the picture stands above the fold.
  await page('Emulation.setTouchEmulationEnabled', { enabled: true });
  await evaluate('window.scrollTo(0, 0); document.querySelector("#open-clips").click()');
  await until(() => exists('.clip-sheet #clip-view [data-row="Fades"]'), 'the clip sheet');
  await idle();
  await sleep(900);
  const box = () => evaluate('(() => { const s = document.querySelector(".clip-sheet").getBoundingClientRect(); const c = document.querySelector(".clip-sheet .clip-canvas").getBoundingClientRect(); return { top: s.top, height: s.height, canvasTop: c.top, canvasBottom: c.bottom, canvasX: c.x, canvasW: c.width, view: innerHeight }; })()');
  const up = await box();
  assert.ok(up.height >= 0.9 * up.view && up.canvasTop >= up.top && up.canvasBottom <= up.view, JSON.stringify(up));
  // The whole take is in the picture: its end is where the pointer says it is.
  await mouse('mouseMoved', up.canvasX + up.canvasW - 6, up.canvasTop + 150, { buttons: 0 });
  await sleep(200);
  assert.match(await bubble(), /^Ends 2\.9/, 'the take is not fitted to the sheet');
  // The sheet's title and close key stand in for the head of the view.
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".clip-sheet .clip-back")).display'), 'none');
  await shot('phone-sheet');
  // A finger dragged down the picture pans or draws; the sheet stays where it is.
  const finger = (type, y) => page('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: up.canvasX + up.canvasW / 2, y }] });
  await finger('touchStart', up.canvasTop + 90);
  for (let i = 1; i <= 10; i += 1) await finger('touchMove', up.canvasTop + 90 + i * 24);
  await sleep(200);
  // Measured with the finger still down: a sheet that followed would spring back afterwards.
  assert.ok(Math.abs((await box()).top - up.top) < 2, 'the drag moved the sheet');
  await finger('touchEnd', 0);
  await sleep(900);
  assert.ok(await exists('.clip-sheet #clip-view'), 'the drag closed the sheet');
  await press('.clip-sheet .sheet-close button');
  await until(async () => !(await exists('.clip-sheet #clip-view')) && (await evaluate('document.querySelector("#clip-view").hidden')), 'the sheet closed the view');
  assert.notEqual(await evaluate('getComputedStyle(document.querySelector("#workspace > .panel.center")).display'), 'none');
  // It opens again in the same sheet.
  await evaluate('document.querySelector("#open-clips").click()');
  await until(() => exists('.clip-sheet #clip-view [data-row="Fades"]'), 'the clip sheet again');
  assert.equal(await evaluate('document.querySelectorAll(".clip-sheet").length'), 1);
  assert.deepEqual(exceptions, []);
  console.log('PASS clip view');
} finally {
  browser?.kill();
  await studio?.close();
  await cleanup(tmp).catch(() => {});
}
