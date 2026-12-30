// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/recordings.browser.mjs
// A second recording gets onto a track the ways a person has: dragged from the shelf, added with its button,
// dropped as a file and picked in the file chooser. Made-up tones, checked against what was saved, and what Live
// holds against what the export renders, sample for sample. SHOTS=<dir> keeps pictures at 1280 and 390 px.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const shots = process.env.SHOTS;
const tmp = await tempDir('paw-recordings-');
const dir = join(tmp, 'song');
const outside = join(tmp, 'outside');
const chorus = join(outside, 'Chorus take.wav');
const broken = join(outside, 'notes.wav');

await mkdir(outside, { recursive: true });
execFileSync(findPython(), ['-B', '-c', `
import sys, numpy as np, soundfile as sf
from pathlib import Path
sys.path.insert(0, sys.argv[3] + "/Tools")
import project, midi_ops
S = 48000
def tone(seconds, hz, rate=S):
    t = np.arange(int(seconds * rate)) / rate
    x = (0.25 * np.sin(2 * np.pi * hz * t) * np.minimum(1.0, np.minimum(t / 0.01, (seconds - t) / 0.01))).astype(np.float32)
    return np.stack([x, x], 1)
root = Path(sys.argv[1])
project.init_song(root, name="Recordings Check", bpm=120.0, bars=8)
(root / "takes").mkdir(exist_ok=True)
sf.write(root / "takes" / "vox.wav", tone(4.0, 440.0), S, subtype="FLOAT")
project.add_track(root, "vox", "stem", "takes/vox.wav")
midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats", "notes": [{"beat": 0, "dur": 1, "pitch": 60, "vel": 90}]}, root / "midi" / "keys.mid")
project.add_track(root, track_id="keys", kind="midi", source="midi/keys.mid", engine={"type": "synth", "name": "pluck", "preset": None, "params": {}})
# Another rate than the song's, so the copy is a conversion and the original must stay as it was.
# It swells and falls, so that it reads apart from the track's own recording in the waveforms.
swell = 0.25 + 0.75 * np.sin(2 * np.pi * 1.5 * np.arange(2 * 44100) / 44100) ** 2
sf.write(sys.argv[2], tone(2.0, 660.0, 44100) * swell[:, None], 44100, subtype="PCM_16")
`, dir, chorus, repoRoot]);
await writeFile(broken, 'these are words, not sound');
const original = await readFile(chorus);

const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const clips = async (track = 'vox') => ((await song()).tracks[track].clips || []).map((c) => [c.source || null, c.start_bar ?? 0]);
let studio;
let browser;
const exceptions = [];
try {
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  async function renderSong() {
    const res = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    for (let i = 0; i < 300; i += 1) {
      const job = (await get(studio.base, '/api/jobs?id=demo')).data.jobs.find((item) => item.id === res.data.job.id);
      if (job && job.status !== 'running') return assert.equal(job.status, 'done', JSON.stringify(job));
      await sleep(200);
    }
    throw new Error('The render did not finish.');
  }
  await renderSong();
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--autoplay-policy=no-user-gesture-required',
    '--disable-extensions', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const drags = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      if (item.method === 'Input.dragIntercepted') drags.push(item.params.data);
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
  await page('Page.enable');
  await page('DOM.enable');
  const screen = (width, height, mobile = false) => Promise.all([
    page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }),
    page('Emulation.setTouchEmulationEnabled', { enabled: mobile }),
  ]);
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, userGesture: true, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (check, label) => {
    let got;
    for (let i = 0; i < 150; i += 1) {
      got = await check().catch((error) => error.message);
      if (got === true) return;
      await sleep(100);
    }
    throw new Error((label || String(check)) + ' never held: ' + JSON.stringify(got) + ' status: ' + await status() + ' ' + exceptions.join(' | ').slice(0, 600));
  };
  const same = async (read, want, label) => until(async () => {
    const got = await read();
    return JSON.stringify(got) === JSON.stringify(want) || got;
  }, label);
  // What Studio says last: the status line, or what it could not do.
  const status = () => evaluate('(() => { const alert = document.querySelector("#alert"); return alert.hidden ? document.querySelector("#status").textContent : alert.textContent; })()');
  const says = (part) => until(async () => (await status()).includes(part) || false, 'the status says ' + part);
  const visible = (selector) => 'const el = [...document.querySelectorAll(' + JSON.stringify(selector) + ')].find((n) => n.getClientRects().length);';
  const point = async (selector, along = 0.5) => {
    await until(() => evaluate('(() => {' + visible(selector) + 'return Boolean(el); })()'), selector + ' is shown');
    return evaluate('(() => {' + visible(selector) + 'el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width * ' + along + ', y: b.y + b.height / 2 }; })()');
  };
  const mouse = (type, x, y, extra) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
  const click = async (selector) => {
    const { x, y } = await point(selector);
    await mouse('mouseMoved', x, y, { button: 'none' });
    await mouse('mousePressed', x, y, { clickCount: 1 });
    await mouse('mouseReleased', x, y, { clickCount: 1 });
    await sleep(250);
  };
  const tap = async (selector) => {
    await sleep(300);
    const { x, y } = await point(selector);
    await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(300);
  };
  const drag = async (from, to, along) => {
    await page('Input.setInterceptDrags', { enabled: true });
    const a = await point(from);
    drags.length = 0;
    await mouse('mouseMoved', a.x, a.y, { button: 'none' });
    await mouse('mousePressed', a.x, a.y, { clickCount: 1 });
    await mouse('mouseMoved', a.x + 12, a.y + 8, { buttons: 1 });
    for (let i = 0; i < 20 && !drags.length; i++) await sleep(50);
    assert.ok(drags.length, 'a drag starts from ' + from);
    const b = await point(to, along);
    for (const type of ['dragEnter', 'dragOver', 'drop']) await page('Input.dispatchDragEvent', { type, x: b.x, y: b.y, data: drags[0] });
    await mouse('mouseReleased', b.x, b.y, { clickCount: 1 });
    await page('Input.setInterceptDrags', { enabled: false });
    await sleep(300);
  };
  // A file from the desktop, let go over `to`.
  const dropFile = async (path, to, along) => {
    const b = await point(to, along);
    const data = { items: [], files: [path], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await page('Input.dispatchDragEvent', { type, x: b.x, y: b.y, data });
    await sleep(300);
  };
  const shot = async (name) => {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    await sleep(600);
    const { data } = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(shots, name + '.png'), Buffer.from(data, 'base64'));
  };
  const tab = '#shelf ui-tabs-tab[value="recordings"] button';
  const lane = (id) => '.lane[data-key="track:' + id + '"]';
  const body = (id) => lane(id) + ' .lane-body';
  const rowOf = (source) => '#shelf [data-key="recording:' + source + '"]';
  const button = async (text) => {
    await until(() => evaluate('(() => { const el = [...document.querySelectorAll("button")].find((n) => n.getClientRects().length && n.textContent === ' + JSON.stringify(text) + '); if (!el) return false; el.setAttribute("data-wanted", "1"); return true; })()'), 'the button ' + text);
    await click('[data-wanted="1"]');
    await evaluate('document.querySelector("[data-wanted]")?.removeAttribute("data-wanted")');
  };

  // Live holds the same samples the export writes.
  const laidAgainstExport = async (track) => {
    await renderSong();
    return evaluate(`(async () => {
      const { live } = await import('/live.js');
      const { laidStem, clipPieces } = await import('/clip/live.js');
      const { state } = await import('/state.js');
      const { hooks } = await import('/hooks.js');
      await hooks.loadSong(state.songId, { keepTag: true });
      await live.ensure();
      await live.load();
      await clipPieces('` + track + `', 0);
      await live.refresh(() => true);
      const laid = laidStem('` + track + `');
      const res = await fetch('/api/audio?id=demo&tag=studio&kind=raw&name=` + track + `&fresh=1');
      const { floatWav } = await import('/clip/core.js');
      const file = floatWav(await res.arrayBuffer());
      let worst = 0, at = 0, loud = 0;
      for (let c = 0; c < 2; c += 1) {
        const x = laid.getChannelData(c);
        for (let i = 0; i < x.length; i += 1) {
          const off = Math.abs(x[i] - file[2 * i + c]);
          if (off > worst) { worst = off; at = i; }
          loud = Math.max(loud, Math.abs(x[i]));
        }
      }
      return { worst, at, loud, frames: laid.length, file: file.length / 2 };
    })()`);
  };

  await screen(1280, 800);
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await until(() => evaluate('Boolean(document.querySelector(' + JSON.stringify(tab) + ') && document.querySelector("[data-channel]") && document.querySelector(' + JSON.stringify(body('vox') + ' canvas') + '))'), 'Studio is up');
  await sleep(500);
  await click(lane('vox') + ' button[aria-pressed]');
  await click(tab);

  // Dragged from the shelf onto the lane: the clip starts in the bar under the pointer.
  const bars = await evaluate("import('/state.js').then(({ state, timing }) => state.render.receipt.seconds / timing(state.song.song).bar)");
  const along = (bar) => (bar + 0.5) / bars;
  await drag(rowOf('takes/vox.wav'), body('vox'), along(3));
  await same(clips, [[null, 0], ['takes/vox.wav', 3]].map(([s, b], i) => [i ? null : s, b]), 'a recording dragged to bar 4');

  // A file from the desktop: copied into the song at its rate, the original as it was.
  await dropFile(chorus, body('vox'), along(5));
  await until(async () => (await clips()).length === 3 || await clips(), 'the dropped file is a clip');
  const kept = (await clips())[2][0];
  assert.match(kept, /^recordings\/Chorus_take-[0-9a-f]{8}\.wav$/);
  await same(clips, [[null, 0], [null, 3], [kept, 5]], 'a file dropped on bar 6');
  await says('Added Chorus take.wav to vox at bar 6.');
  assert.deepEqual(await readFile(chorus), original, 'the original file was changed');
  // The same file again is kept once: a further clip of the same recording.
  await dropFile(chorus, body('vox'), along(6));
  await same(clips, [[null, 0], [null, 3], [kept, 5], [kept, 6]], 'the same file again');
  // Its message is up before the next drop, or it would cover that one's.
  await says('Added Chorus take.wav to vox at bar 7.');

  // What cannot be read as sound says so, and nothing changes.
  const before = JSON.stringify((await song()).tracks);
  await dropFile(broken, body('vox'), along(1));
  await says('could not be read as sound');
  assert.equal(JSON.stringify((await song()).tracks), before);
  assert.deepEqual(await readdir(join(dir, 'takes')), ['vox.wav']);
  assert.deepEqual(await readdir(join(dir, 'recordings')), [kept.split('/')[1]]);
  // A track that plays notes takes no recording.
  await dropFile(chorus, body('keys'), along(1));
  await says('keys plays notes. Drop Chorus take.wav on a recording track.');
  assert.equal(JSON.stringify((await song()).tracks), before);

  // Live lays both recordings, and holds what the export writes.
  const laid = await laidAgainstExport('vox');
  assert.deepEqual([laid.frames, laid.worst, laid.loud > 0.2], [laid.file, 0, true], 'Live against export ' + JSON.stringify(laid));

  // The clip view shows both, each trimmed against its own length.
  await click(lane('vox') + ' button[aria-pressed]');
  await evaluate("import('/clip/view.js').then(({ open }) => open('vox'))");
  await until(() => evaluate('Boolean(document.querySelector("#clip-view [data-row=\\"Clip\\"]")) && !document.querySelector("#clip-view").hasAttribute("aria-busy")'), 'the clip view is read');
  await evaluate('document.querySelector("#clip-view").scrollIntoView({ block: "start" }); window.scrollBy(0, -90)');
  await shot('clip-1280');
  await evaluate("import('/clip/view.js').then(({ close }) => close())");
  await evaluate('window.scrollTo(0, 0)');
  await shot('arrangement-1280');

  // Undo takes back one added recording at a time.
  await click('#session-undo');
  await same(clips, [[null, 0], [null, 3], [kept, 5]], 'one Undo, one recording back off');

  // The button in the shelf adds at the playhead.
  await click(lane('vox') + ' button[aria-pressed]');
  await click(tab);
  await evaluate("import('/playback.js').then(({ seek }) => seek(4.1))");
  assert.equal(await evaluate('document.querySelector(' + JSON.stringify(rowOf(kept) + ' b') + ').textContent'), 'Chorus_take');
  await click(rowOf(kept));
  await button('Add to vox');
  await same(clips, [[null, 0], [null, 3], [kept, 5], [kept, 2]], 'Add to vox at the playhead');

  // Picked in the browser's file chooser, where dragging is not possible.
  await page('Page.setInterceptFileChooserDialog', { enabled: true });
  await button('Add a sound file to vox…');
  const { root } = await page('DOM.getDocument');
  const { nodeId } = await page('DOM.querySelector', { nodeId: root.nodeId, selector: '#recording-file' });
  await evaluate("import('/playback.js').then(({ seek }) => seek(14.1))");
  await page('DOM.setFileInputFiles', { nodeId, files: [chorus] });
  await until(async () => (await clips()).length === 5 || await clips(), 'the picked file is a clip');
  assert.equal((await clips())[4][0], kept);

  // Empty space takes a file as a recording track of its own.
  await dropFile(chorus, '#drop-new');
  await until(async () => Object.keys((await song()).tracks).length === 3 || Object.keys((await song()).tracks), 'a new track');
  const made = (await song()).tracks.Chorus_take;
  assert.deepEqual([made.kind, made.source, made.clips ?? null], ['stem', kept, null]);
  await says('Added the track Chorus_take');

  // On a phone there is nothing to drag: the sheet has the same two buttons.
  await screen(390, 844, true);
  await page('Page.reload');
  await until(() => evaluate('Boolean(document.querySelector("#shelf-phone-add")?.getClientRects().length && document.querySelector(' + JSON.stringify(body('vox')) + '))'), 'the phone page');
  await sleep(500);
  await tap(lane('vox') + ' button[aria-pressed]');
  await sleep(300);
  await evaluate('document.querySelectorAll("ui-drawer").forEach((d) => { d.open = false; })');
  await shot('arrangement-390');
  await evaluate("import('/hooks.js').then(({ hooks }) => hooks.openShelf('track:vox'))");
  // The sheet slides up; a tap before it rests lands beside the tab.
  await sleep(900);
  await tap('.shelf-sheet ui-tabs-tab[value="recordings"] button');
  await tap('.shelf-sheet [data-key="recording:' + kept + '"]');
  await shot('shelf-390');
  await evaluate("import('/clip/view.js').then(async ({ open }) => { document.querySelectorAll('ui-drawer').forEach((d) => { d.open = false; }); await open('vox'); })");
  await until(() => evaluate('Boolean(document.querySelector("#clip-view canvas")) && !document.querySelector("#clip-view").hasAttribute("aria-busy")'), 'the clip sheet is read');
  await shot('clip-390');

  // One clip's recording gone: Live plays the other clips and Studio names the file.
  await screen(1280, 800);
  await rm(join(dir, kept));
  await page('Page.reload');
  await until(() => evaluate('Boolean(document.querySelector(' + JSON.stringify(body('vox') + ' canvas') + '))'), 'Studio is up without the file');
  await sleep(500);
  const peaks = await evaluate(`(async () => {
    const { live } = await import('/live.js');
    const { laidStem, clipPieces } = await import('/clip/live.js');
    await live.ensure();
    await live.load();
    await clipPieces('vox', 0);
    await live.refresh(() => true);
    const x = laidStem('vox').getChannelData(0);
    return [0, 2, 5].map((bar) => { let top = 0; for (let i = bar * 96000; i < bar * 96000 + 48000; i += 1) top = Math.max(top, Math.abs(x[i])); return top; });
  })()`);
  assert.deepEqual(peaks.map((peak) => peak > 0.2 ? 'heard' : peak === 0 ? 'silent' : peak), ['heard', 'silent', 'silent'], 'its own clip, then the two on the missing recording');
  await says('Recording missing from the song folder: ' + kept);
  await evaluate("import('/clip/view.js').then(({ open }) => open('vox'))");
  await until(() => evaluate('document.querySelector("#clip-view .clip-note")?.textContent.includes(' + JSON.stringify(kept) + ') || document.querySelector("#clip-view .clip-note")?.textContent'), 'the clip view names it');
  await evaluate('document.querySelector("#clip-view").scrollIntoView({ block: "start" }); window.scrollBy(0, -90)');
  await shot('missing-1280');
  // A silent clip can still be chosen, and says why it has no sound.
  await click('#clip-view .clip-head [aria-label^="Clip c"]');
  await evaluate("[...document.querySelectorAll('ui-menu-item, [role^=menuitem]')].find((n) => n.getClientRects().length && n.textContent.includes('c3')).click()");
  await until(() => evaluate('document.querySelector("#clip-view .clip-note")?.textContent.startsWith("This clip is silent") || document.querySelector("#clip-view .clip-note")?.textContent'), 'the chosen clip says it is silent');
  await click('#clip-view ui-segmented-control-item[value="notes"]');
  await sleep(1500);
  await until(() => evaluate('[...document.querySelectorAll("#clip-view .clip-tools p")].some((n) => n.textContent.startsWith("This clip is silent")) || document.querySelector("#clip-view .clip-tools").textContent'), 'the notes tab says the same');
  await shot('missing-notes-1280');

  assert.deepEqual(exceptions, []);
  console.log('PASS recordings in Studio: ' + JSON.stringify(laid));
} finally {
  if (browser) {
    browser.kill();
    await new Promise((resolve) => (browser.exitCode === null && browser.signalCode === null ? browser.once('exit', resolve) : resolve()));
  }
  await studio?.close();
  await cleanup(tmp);
}
