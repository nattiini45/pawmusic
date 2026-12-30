// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/strings-controls.browser.mjs
// The four string instruments are put on the song from the shelf and from the search, rendered and played, and
// every control of the instrument panel is changed, undone and read back from the song file, at desktop and
// phone width. With PAWMUSIC_HOME unset the sample banks are two made-up tones. PICTURES=<folder> keeps screenshots.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const line = (pitches, step) => pitches.map((pitch, i) => ({ beat: i * step, dur: step * 0.9, pitch, vel: 100 }));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const GUITAR = line([40, 47, 52, 55, 59, 55, 52, 47, 45, 52, 57, 60, 64, 60, 57, 52], 0.5);
const BASS = line([28, 28, 33, 33, 31, 31, 35, 33], 1);
const SHELF = [
  { id: 'ringing-guitar', name: 'Ringing guitar', track: 'arp', notes: GUITAR, engine: { type: 'strings', name: 'recorded', preset: 'clean-arpeggio' } },
  { id: 'ringing-bass', name: 'Ringing bass', track: 'low', notes: BASS, engine: { type: 'strings', name: 'recorded', preset: 'fingered-bass' } },
  { id: 'modelled-guitar', name: 'Modelled guitar', track: 'arp', notes: GUITAR, engine: { type: 'strings', name: 'modelled', preset: 'modelled-guitar' } },
  { id: 'modelled-bass', name: 'Modelled bass', track: 'low', notes: BASS, engine: { type: 'strings', name: 'modelled', preset: 'modelled-bass' } },
];

const tmp = await tempDir('paw-strings-ui-');
const dir = join(tmp, 'song');
const python = findPython();
const home = process.env.PAWMUSIC_HOME;
if (!home) {
  const runtime = join(tmp, 'runtime');
  for (const [folder, name, hz, key] of [['Electric/EGuitarFSBS-direct-test', 'test_bridge.sfz', 164.81, 52], ['Bass/FreePats-ElectricBass-YR', 'FingerBassYR_test.sfz', 55, 33]]) {
    await mkdir(join(runtime, folder), { recursive: true });
    execFileSync(python, ['-B', '-c', 'import sys, numpy as np, soundfile as sf\nt = np.arange(96000) / 48000\nsf.write(sys.argv[1], 0.4 * np.sin(2 * np.pi * float(sys.argv[2]) * t) * np.exp(-t), 48000, subtype="FLOAT")', join(runtime, folder, 'tone.wav'), String(hz)]);
    await writeFile(join(runtime, folder, name), '<region> sample=tone.wav lokey=0 hikey=127 pitch_keycenter=' + key + '\n', 'utf8');
  }
  process.env.PAWMUSIC_HOME = runtime;
}
const pictures = process.env.PICTURES;
let studio;
let mcp;
let browser;
const failures = [];
const exceptions = [];
const check = (ok, message, detail) => { if (process.env.TRACE) console.error('CHECK', ok, message, ok ? '' : JSON.stringify(detail)); if (!ok) failures.push(message + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); };
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const engineOf = async (track) => (await song()).tracks[track]?.engine ?? null;
const saved = async (read, want, ms = 8000) => {
  let got;
  for (let i = 0; i < ms / 100; i++) {
    got = await read().catch((error) => error.message);
    if (JSON.stringify(got) === JSON.stringify(want)) return [true, got];
    await sleep(100);
  }
  return [false, got];
};
const expect = async (message, read, want, ms) => { const [ok, got] = await saved(read, want, ms); check(ok, message, { want, got }); };

try {
  await makeSong({ python, root: dir, name: 'Paper Lantern', bpm: 100, bars: 2, tracks: [
    { id: 'arp', engine: synth('pluck'), notes: GUITAR },
    { id: 'low', engine: synth('sub_bass'), notes: BASS },
    { id: 'drums', engine: synth('kit'), notes: line([36, 36, 36, 36], 2) },
  ] });
  // A bass of one's own, in a folder Studio trusts.
  const own = join(tmp, 'sounds');
  await mkdir(own, { recursive: true });
  execFileSync(python, ['-B', '-c', 'import sys, numpy as np, soundfile as sf\nt = np.arange(48000) / 48000\nsf.write(sys.argv[1], 0.4 * np.sin(2 * np.pi * 55 * t) * np.exp(-t), 48000, subtype="FLOAT")', join(own, 'tone.wav')]);
  await writeFile(join(own, 'My Bass.sfz'), '<region> sample=tone.wav lokey=0 hikey=127 pitch_keycenter=33\n', 'utf8');
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python, plugins: [own] });
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking',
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
  const screen = (width, height, mobile) => Promise.all([
    page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }),
    page('Emulation.setTouchEmulationEnabled', { enabled: mobile }),
  ]);
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 15000) => {
    for (let i = 0; i < ms / 100; i++) {
      if (await evaluate('(async () => Boolean(await (' + expression + ')))()').catch(() => false)) return true;
      await sleep(100);
    }
    throw new Error('Never true: ' + expression + ' ' + exceptions.join(' | ').slice(0, 400));
  };
  // Where to press: the middle of the control, once it stands still there and nothing covers it.
  const point = async (selector) => {
    await until('[...document.querySelectorAll(' + JSON.stringify(selector) + ')].some((n) => n.getClientRects().length)');
    const look = '(() => { const el = [...document.querySelectorAll(' + JSON.stringify(selector) + ')].find((n) => n.getClientRects().length); if (!el) return null; el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); const b = el.getBoundingClientRect(); const x = b.x + b.width / 2; const y = b.y + b.height / 2; const top = document.elementFromPoint(x, y); return { x, y, free: Boolean(top && (el.contains(top) || top.contains(el))), top: top?.outerHTML.slice(0, 160) }; })()';
    let last;
    for (let i = 0; i < 100; i++) {
      const at = await evaluate(look);
      if (at?.free && last && Math.abs(at.x - last.x) < 1 && Math.abs(at.y - last.y) < 1) return { x: at.x, y: at.y };
      last = at;
      await sleep(100);
    }
    throw new Error('Covered or moving: ' + selector + ' ' + JSON.stringify(last));
  };
  const mouse = (type, x, y, extra) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
  const click = async (selector, count = 1) => {
    const { x, y } = await point(selector);
    await mouse('mouseMoved', x, y, { button: 'none' });
    for (let n = 1; n <= count; n++) {
      await mouse('mousePressed', x, y, { clickCount: n });
      await mouse('mouseReleased', x, y, { clickCount: n });
    }
    await sleep(250);
  };
  const tap = async (selector) => {
    await sleep(300);
    const { x, y } = await point(selector);
    await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(300);
  };
  const drag = async (from, to) => {
    await page('Input.setInterceptDrags', { enabled: true });
    const a = await point(from);
    drags.length = 0;
    await mouse('mouseMoved', a.x, a.y, { button: 'none' });
    await mouse('mousePressed', a.x, a.y, { clickCount: 1 });
    await mouse('mouseMoved', a.x + 12, a.y + 8, { buttons: 1 });
    for (let i = 0; i < 20 && !drags.length; i++) await sleep(50);
    assert.ok(drags.length, 'a drag starts from ' + from);
    const b = await evaluate('(() => { const r = document.querySelector(' + JSON.stringify(to) + ').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    for (const type of ['dragEnter', 'dragOver', 'drop']) await page('Input.dispatchDragEvent', { type, x: b.x, y: b.y, data: drags[0] });
    await mouse('mouseReleased', b.x, b.y, { clickCount: 1 });
    await page('Input.setInterceptDrags', { enabled: false });
    await sleep(300);
  };
  const press = async (key, code, text) => {
    await page('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, windowsVirtualKeyCode: code, text });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code });
    await sleep(150);
  };
  const entry = (id) => '#shelf [data-entry="' + id + '"]';
  const tab = (id) => '#shelf ui-tabs-tab[value="' + id + '"] button';
  const lane = (id) => '.lane[data-key="track:' + id + '"]';
  const select = (id) => click(lane(id) + ' button[aria-pressed]');
  const status = () => evaluate('document.querySelector("#status").textContent');

  await screen(1280, 900, false);
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await until('document.querySelector("#shelf ui-tabs-tab") && document.querySelector("[data-channel]")');
  await sleep(800);
  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'strings-test', version: '1' } });
  const agent = async (action, args) => {
    const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args } } });
    assert.equal(res.result.isError, false, res.result.content[0].text);
    return JSON.parse(res.result.content[0].text);
  };
  const shot = async (name) => {
    if (!pictures) return;
    await mkdir(pictures, { recursive: true });
    const { data } = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(pictures, name + '.png'), Buffer.from(data, 'base64'));
  };
  const card = (scope) => scope + ' section.instrument';
  const writeNotes = async (track, notes) => {
    const res = await mcp.request('tools/call', { name: 'studio_write_midi', arguments: { songId: 'demo', track, notes } });
    assert.equal(res.result.isError, false, res.result.content[0].text);
  };
  const choose = async (words) => {
    await evaluate('document.activeElement?.blur()');
    await press('/', 191, '/');
    await until('document.activeElement?.closest(".find-dialog")');
    await page('Input.insertText', { text: words });
    await sleep(300);
    await press('Enter', 13, '\r');
  };
  const pick = (scope, label, value) => evaluate('(() => { const s = document.querySelector(' + JSON.stringify(card(scope) + ' select[aria-label$="› ' + label + '"]') + '); s.value = ' + JSON.stringify(value) + '; s.dispatchEvent(new Event("change", { bubbles: true })); return s.value; })()');
  // The starting point is the grouped list of sounds: opened, one picked, closed again.
  const startButton = (scope) => card(scope) + ' .sounds-now';
  const startList = async (scope, open) => {
    await evaluate('(() => { const b = document.querySelector(' + JSON.stringify(startButton(scope)) + '); if ((b.getAttribute("aria-expanded") === "true") !== ' + open + ') b.click(); })()');
    if (open) await until('document.querySelector(' + JSON.stringify(card(scope) + ' ui-listbox-item') + ')');
  };
  const pickStart = async (scope, preset) => {
    await startList(scope, true);
    await evaluate('document.querySelector(' + JSON.stringify(card(scope) + ' ui-listbox-item[value="p:' + preset + '"]') + ').click()');
    await sleep(200);
    await startList(scope, false);
  };
  // The name of the starting point the closed list shows.
  const startName = (scope) => evaluate('document.querySelector(' + JSON.stringify(startButton(scope)) + ')?.getAttribute("aria-label").split(": ").pop()');
  // One Undo at a time: a second press while the first is still loading is ignored by Studio.
  const ready = () => until('!document.querySelector("#session-undo").disabled', 60000);
  const undo = async () => {
    await ready();
    if (process.env.TRACE) console.error('UNDO', await evaluate('(() => { const b = document.querySelector("#session-undo"); return JSON.stringify([b.disabled, b.title, b.getAttribute("aria-label")]); })()'));
    await evaluate('document.querySelector("#session-undo").click()');
    await sleep(500);
    await ready();
    await idle();
    if (process.env.TRACE) console.error('STATUS', await status());
  };
  // Studio's Undo takes back one's own changes, so the agent takes back the notes it wrote.
  const agentUndo = async () => {
    const res = await mcp.request('tools/call', { name: 'studio_undo', arguments: { songId: 'demo' } });
    assert.equal(res.result.isError, false, res.result.content[0].text);
    await sleep(500);
    await idle();
  };
  const idle = () => until('!document.querySelector("#engine-busy") && Promise.all([import("/state.js"), import("/jobs.js")]).then(([m, j]) => !m.state.rendering && !j.renderComing() && !m.state.jobs.some((job) => job.status === "running"))', 120000);
  const rendered = async (track) => {
    await until('Promise.all([import("/state.js"), fetch("/api/track/print?id=demo&track=' + encodeURIComponent(track) + '").then((r) => r.json())]).then(([m, p]) => m.state.raw?.tracks?.["' + track + '"]?.raw === p.file)', 120000);
  };
  // Plays from the start and reads what the browser actually holds for the track: the printed strings.
  const plays = async (track, message) => {
    // Play is pressed once the finished render is loaded, as its arrival stops the transport.
    await until('import("/jobs.js").then((m) => !m.renderComing())', 120000);
    await sleep(500);
    // An agent's edit leaves the Engine master chosen; the strings are heard in the Live mix here.
    await evaluate('document.querySelector("#mode-live").click()');
    await sleep(200);
    await evaluate('document.querySelector("#play").click()');
    const ok = await until('Promise.all([import("/live.js"), import("/state.js")]).then(([l, s]) => { const b = l.live.buffers.get(' + JSON.stringify(track) + '); if (!s.state.playing || !b?.getChannelData) return false; const x = b.getChannelData(0); for (let i = 0; i < x.length; i += 7) if (Math.abs(x[i]) > 0.01) return true; return false; })', 60000).catch(() => false);
    const position = 'document.querySelector("#position").textContent';
    const before = await evaluate(position);
    const moved = await until(position + ' !== ' + JSON.stringify(before), 8000).catch(() => false);
    const transport = 'Promise.all([import("/live.js"), import("/state.js")]).then(([l, s]) => ({ mode: s.state.mode, playing: s.state.playing, running: l.live.running, priming: l.live.priming, context: l.live.ctx?.state, now: l.live.ctx?.currentTime, startedAt: l.live.startedAt, delay: l.live.delay?.(), time: l.live.time(), said: document.querySelector("#status").textContent }))';
    check(ok && moved, message + ' plays', { ok, before, after: await evaluate(position), transport: await evaluate(transport) });
    await evaluate('document.querySelector("#stop").click()');
    await sleep(200);
  };

  // ---- desktop: each of the four from the shelf and from the search -------------
  await click(tab('instruments'));
  await shot('desktop-shelf');
  for (const entry_ of SHELF) {
    const { id, name, track, engine } = entry_;
    await select(track);
    await click(tab('instruments'));
    await click(entry(id));
    await click('#shelf .shelf-picked button:not(.primary)');
    await expect(name + ': "Use on" puts it on the chosen track', () => engineOf(track), engine);
    await rendered(track);
    await idle();
    await until('document.querySelector(' + JSON.stringify(card('#pane-inspector')) + ')');
    await sleep(1000);
    await expect(name + ': nothing asks for a render once it is printed', () => evaluate('document.querySelector("#pane-inspector [data-print-note]").textContent'), '');
    await plays(track, name + ' on ' + track);
    await shot('desktop-panel-' + id);
    await undo();
    await expect(name + ': Undo gives the track its synth back', async () => (await engineOf(track)).type, 'synth');

    await click(tab('instruments'));
    await click(entry(id), 2);
    await expect(name + ': a double-click makes a new track', () => engineOf(name), engine);
    await idle();
    await undo();
    await expect(name + ': and Undo takes the track away', () => engineOf(name), null);

    await select(track);
    await choose(name.toLowerCase());
    await expect(name + ': the search makes a new track', () => engineOf(name), engine);
    await until('document.querySelector("#pane-inspector h2")?.textContent === ' + JSON.stringify(name));
    await writeNotes(name, entry_.notes);
    // Its print is what plays: no render is asked for.
    await rendered(name);
    await idle();
    await expect(name + ': the note goes once it is printed', () => evaluate('document.querySelector("#pane-inspector [data-print-note]").textContent'), '', 30000);
    await plays(name, name + ' from the search');
    await agentUndo();
    await undo();
    await expect(name + ': both Undo steps take it back', () => engineOf(name), null);
  }

  // ---- desktop: every control --------------------------------------------------
  await select('arp');
  await click(tab('instruments'));
  await click(entry('modelled-guitar'));
  await click('#shelf .shelf-picked button:not(.primary)');
  await expect('modelled guitar on arp', () => engineOf('arp'), SHELF[2].engine);
  await idle();
  const inspector = '#pane-inspector';
  await evaluate('document.querySelector("#pane-inspector button[aria-label$=\'› All settings\']").click()');
  await until('document.querySelector("#pane-inspector section.instrument [data-control]")');
  const catalogue = await evaluate('fetch("/api/instruments").then((r) => r.json()).then((r) => r.strings)');

  const everyControl = async (scope, instrument) => {
    // The reader of high notes is chosen in the Sound variants fieldset above, not inside All settings.
    const controls = catalogue.settings[instrument].filter((control) => control.name !== 'high_notes');
    check(await evaluate('document.querySelectorAll(' + JSON.stringify(card(scope) + ' [data-control]') + ').length') === controls.length, instrument + ': the panel has every control of the core');
    for (const control of controls) {
      const at = card(scope) + ' [data-control="' + control.name + '"]';
      await until('document.querySelector(' + JSON.stringify(at) + ')');
      let want;
      if (control.scale === 'switch') {
        want = !control.default;
        await click(at + ' ui-switch');
      } else if (control.scale === 'choice') {
        want = control.values[(control.default + 1) % control.values.length];
        await click(at + ' ui-segmented-control-item[value="' + want + '"]');
      } else {
        want = control.default === control.max ? control.min : control.max;
        if (await evaluate('Boolean(document.querySelector(' + JSON.stringify(at + ' .numbox input') + '))')) {
          await click(at + ' .numbox input');
          await evaluate('document.querySelector(' + JSON.stringify(at + ' .numbox input') + ').select()');
          await page('Input.insertText', { text: String(want) });
          await press('Enter', 13, '\r');
        } else {
          // Fret position hides its number box while set to Automatic (< 0); move it with the slider thumb.
          const box = await evaluate('(() => { const r = document.querySelector(' + JSON.stringify(at + ' ui-slider-control') + ').getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2, w: r.width }; })()');
          const thumb = await point(at + ' ui-slider-thumb');
          const toX = control.default === control.max ? box.x + 2 : box.x + box.w - 2;
          await mouse('mouseMoved', thumb.x, thumb.y, { button: 'none' });
          await mouse('mousePressed', thumb.x, thumb.y, { clickCount: 1, buttons: 1 });
          await mouse('mouseMoved', toX, box.y, { buttons: 1 });
          await mouse('mouseReleased', toX, box.y, { clickCount: 1 });
        }
      }
      const settings = async () => (await engineOf('arp')).settings?.[control.name] ?? null;
      await expect(instrument + ' ' + control.label + ' is saved', settings, want);
      if (process.env.TRACE && (await settings()) !== want) {
        console.error('JOURNAL', JSON.stringify(await evaluate('fetch("/api/journal?id=demo").then((r) => r.json()).then((r) => r.entries.slice(-4).map((x) => x.text))')));
        await shot('debug-' + instrument + '-' + control.name);
      }
      await sleep(300);
      await undo();
      await expect(instrument + ' ' + control.label + ' is undone', settings, null);
      await sleep(300);
    }
  };
  await everyControl(inspector, 'modelled');

  // A slider is dragged too, and Reset takes the setting out again.
  const ringSlider = card(inspector) + ' [data-control="ring"] ui-slider-control';
  const wide = await evaluate('document.querySelector(' + JSON.stringify(ringSlider) + ').getBoundingClientRect().width');
  check(wide >= 120, 'a fader is long enough to set by hand', wide);
  const grip = await point(ringSlider + ' ui-slider-thumb');
  await mouse('mouseMoved', grip.x, grip.y, { button: 'none' });
  await mouse('mousePressed', grip.x, grip.y, { clickCount: 1, buttons: 1 });
  await mouse('mouseMoved', grip.x + wide / 4, grip.y, { buttons: 1 });
  await mouse('mouseReleased', grip.x + wide / 4, grip.y, { clickCount: 1 });
  await expect('dragging a fader saves', async () => (await engineOf('arp')).settings?.ring > 0.35, true);
  await sleep(500);
  await click(card(inspector) + ' [data-control="ring"] button.reset');
  await expect('Reset goes back to the starting point', async () => (await engineOf('arp')).settings ?? null, null);
  await idle();
  await shot('desktop-settings-modelled');

  await click(card(inspector) + ' ui-segmented-control-item[value="recorded"]');
  await expect('Recorded is chosen', async () => (await engineOf('arp')).name, 'recorded');
  await idle();
  await until('document.querySelector(' + JSON.stringify(card(inspector) + ' select[aria-label$="› Sound bank"]') + ')', 30000);
  await everyControl(inspector, 'recorded');

  await pickStart(inspector, 'strumming');
  await expect('a starting point is chosen', () => engineOf('arp'), { type: 'strings', name: 'recorded', preset: 'strumming' });
  await sleep(400);
  await pick(inspector, 'Sound bank', 'finger-bass');
  await expect('a bank is chosen', async () => (await engineOf('arp')).bank, 'finger-bass');
  await sleep(400);
  await undo();
  await expect('and undone', async () => (await engineOf('arp')).bank ?? null, null);
  await pick(inspector, 'Tuning', 'drop-d');
  await expect('a tuning is chosen', async () => (await engineOf('arp')).tuning, 'drop-d');
  await sleep(400);
  await pick(inspector, 'Tuning', 'own');
  const typed = card(inspector) + ' input[aria-label$="› Own open strings"]';
  await until('document.querySelector(' + JSON.stringify(typed) + ')');
  await evaluate('(() => { const i = document.querySelector(' + JSON.stringify(typed) + '); i.value = "D2 A2 D3 G3 A3 D4"; i.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await expect('own open strings are saved', async () => (await engineOf('arp')).tuning, [38, 45, 50, 55, 57, 62]);
  await sleep(400);
  await undo();
  await expect('and undone', async () => (await engineOf('arp')).tuning, 'drop-d');

  // Every starting point is listed by name with its line; choosing one keeps nothing of the one before.
  const listed = async () => {
    await startList(inspector, true);
    const items = await evaluate('[...document.querySelectorAll(' + JSON.stringify(card(inspector) + ' ui-listbox-item') + ')].map((o) => ({ value: o.getAttribute("value").slice(2), name: o.querySelector("b").textContent, line: o.querySelector("small")?.textContent || "", disabled: o.hasAttribute("data-disabled") }))');
    await startList(inspector, false);
    return items;
  };
  const offered = await listed();
  check(offered.map((o) => o.name.replace(' (bank not installed)', '')).join() === 'Ringing guitar,Strummed guitar,Ringing bass,Ringing picked bass,Modelled guitar,Palm-muted guitar,Lead guitar,Modelled bass' && offered.every((o) => o.line), 'the panel lists every starting point by name with a line', offered);
  for (const point of offered.filter((o) => !o.disabled)) {
    const before = await engineOf('arp');
    if (await startName(inspector) === point.name) continue;
    await pickStart(inspector, point.value);
    const recordedPoint = ['clean-arpeggio', 'strumming', 'fingered-bass', 'picked-bass'].includes(point.value);
    const want = { type: 'strings', name: recordedPoint ? 'recorded' : 'modelled', preset: point.value };
    await expect('panel: ' + point.name, () => engineOf('arp'), want);
    await sleep(400);
    await undo();
    await expect('panel: ' + point.name + ' is one Undo', () => engineOf('arp'), before);
    await sleep(400);
  }

  // What the agent changes is shown by the open panel.
  const set = await mcp.request('tools/call', { name: 'studio_set_engine', arguments: { songId: 'demo', track: 'arp', type: 'strings', name: 'modelled', preset: 'tight-muted', settings: { mute: 0.8 } } });
  assert.equal(set.result.isError, false, set.result.content[0].text);
  await expect('the panel shows what the agent set', async () => (await startName(inspector)) + ' ' + await evaluate('document.querySelector(' + JSON.stringify(card(inspector) + ' [data-control="mute"] .ctl-value') + ')?.textContent'), 'Palm-muted guitar 0.80', 30000);
  await rendered('arp');
  await expect('and is heard from its print, with no render asked for', () => evaluate('document.querySelector("#pane-inspector [data-print-note]").textContent'), '', 30000);

  // With something only a render can play, Engine master keeps the render file, and the strings do wait for one.
  const master = (await song()).master;
  const setMaster = (next) => mcp.request('tools/call', { name: 'studio_set_master', arguments: { songId: 'demo', master: next } });
  await setMaster({ limiter: 'fixed_gain', ceiling_db: -1 });
  await evaluate('document.querySelector("#mode-master").click()');
  await expect('where Engine master plays the render file, the strings say they wait for a render', () => evaluate('Boolean(document.querySelector("#pane-inspector [data-print-note] button"))'), true, 30000);
  await shot('desktop-note');
  await setMaster({ limiter: master.limiter ?? 'maximizer', ceiling_db: master.ceiling_db ?? null });
  await expect('and not once it does not', () => evaluate('document.querySelector("#pane-inspector [data-print-note]").textContent'), '', 30000);

  // One's own bass SFZ is tuned as a bass without saying so, and stays one on the modelled strings.
  await undo();
  await pickStart(inspector, 'fingered-bass');
  await expect('a bass starting point', async () => (await engineOf('arp')).preset, 'fingered-bass');
  await idle();
  await until('document.querySelector(' + JSON.stringify(card(inspector) + ' select[aria-label$="› Sound bank"]') + ')', 30000);
  const mine = await evaluate('[...document.querySelector(' + JSON.stringify(card(inspector) + ' select[aria-label$="› Sound bank"]') + ').options].find((o) => o.textContent === "My Bass")?.value');
  check(Boolean(mine), 'an own SFZ is offered as a sound bank');
  await pickStart(inspector, 'clean-arpeggio');
  await expect('a guitar starting point', async () => (await engineOf('arp')).preset, 'clean-arpeggio');
  await idle();
  await mcp.request('tools/call', { name: 'studio_set_engine', arguments: { songId: 'demo', track: 'arp', type: 'strings', name: 'recorded', preset: '', tuning: '', settings: {}, path: await evaluate(JSON.stringify(mine) + '.slice(5)') } });
  await expect('the own bass is on the track', async () => Object.keys(await engineOf('arp')).sort(), ['name', 'path', 'type']);
  await expect('the panel says it is tuned as a bass', () => evaluate('document.querySelector(' + JSON.stringify(card(inspector) + ' select[aria-label$="› Tuning"] option[value=""]') + ')?.textContent'), 'Automatic: bass', 30000);
  await idle();
  await click(card(inspector) + ' ui-segmented-control-item[value="modelled"]');
  await expect('modelled strings keep the bass tuning', async () => (await engineOf('arp')).tuning, 'bass');
  await idle();

  // With every note gone the track's print is silence, and that is what takes the old one's place.
  await evaluate('import("/jobs.js").then((m) => m.startRender(false))');
  await rendered('arp');
  await idle();
  await writeNotes('arp', []);
  await rendered('arp');
  await expect('an emptied track is heard from its print, with no render asked for', () => evaluate('document.querySelector("#pane-inspector [data-print-note]").textContent'), '', 30000);
  await writeNotes('arp', GUITAR);
  await idle();

  // A locked track shows everything and changes nothing.
  await evaluate('fetch("/api/track/lock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "demo", track: "arp", locked: true }) })');
  await page('Page.reload');
  await until('document.querySelector("[data-channel]")');
  await sleep(800);
  await select('arp');
  await evaluate('document.querySelector("#pane-inspector button[aria-label$=\'› All settings\']")?.getAttribute("aria-expanded") === "false" && document.querySelector("#pane-inspector button[aria-label$=\'› All settings\']").click()');
  await until('document.querySelector("#pane-inspector section.instrument [data-control]")');
  check(await evaluate('[...document.querySelectorAll("#pane-inspector section.instrument select, #pane-inspector section.instrument .numbox input")].every((n) => n.disabled || n.closest("ui-number-input").hasAttribute("read-only"))'), 'a locked track disables the lists');
  const frozen = JSON.stringify(await engineOf('arp'));
  await click(card(inspector) + ' [data-control="mute"] ui-slider-control');
  await sleep(600);
  check(JSON.stringify(await engineOf('arp')) === frozen, 'a locked track keeps its instrument');
  await evaluate('fetch("/api/track/lock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "demo", track: "arp", locked: false }) })');

  // The same panel on the Mixer.
  await click('#view-mixer');
  await sleep(600);
  await shot('desktop-mixer');

  // ---- phone -------------------------------------------------------------------
  await screen(390, 844, true);
  await page('Page.reload');
  await until('document.querySelector("[data-channel]") && document.querySelector("#shelf-phone-add")?.textContent.includes("Add to")');
  await sleep(800);
  await evaluate('document.querySelector("#view-arrangement")?.click()');
  await sleep(500);
  for (const entry_ of SHELF) {
    const { id, name, track, engine } = entry_;
    const before = JSON.stringify(await engineOf(track));
    await tap(lane(track) + ' button[aria-pressed]');
    await tap('ui-drawer-content button[aria-label="' + track + ' › Add from the shelf"]');
    await sleep(400);
    await evaluate('(() => { for (const i of document.querySelectorAll(".shelf-sheet .shelf-search")) { i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); } })()');
    await tap('.shelf-sheet ui-tabs-tab[value="instruments"] button');
    await tap('.shelf-sheet [data-entry="' + id + '"]');
    await shot('phone-shelf-' + id);
    await tap('.shelf-sheet .shelf-picked button:not(.primary)');
    await expect('phone ' + name + ': goes on the chosen track from the shelf', () => engineOf(track), engine);
    await rendered(track);
    await idle();
    // The Channel the shelf was opened from is still there, now with the instrument on it.
    await until('[...document.querySelectorAll(".paw-sheet section.instrument")].some((n) => n.getClientRects().length)');
    await sleep(600);
    await shot('phone-panel-' + id);
    await plays(track, 'phone ' + name);
    await press('Escape', 27);
    await sleep(500);
    await undo();
    await expect('phone ' + name + ': Undo gives the track back', async () => JSON.stringify(await engineOf(track)), before);

    await tap(lane(track) + ' button[aria-pressed]');
    await tap('ui-drawer-content button[aria-label="' + track + ' › Add from the shelf"]');
    await sleep(400);
    await evaluate('(() => { const i = [...document.querySelectorAll(".shelf-sheet .shelf-search")].find((n) => n.getClientRects().length); i.value = ' + JSON.stringify(name.toLowerCase()) + '; i.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await sleep(400);
    await tap('.shelf-sheet .shelf-results [data-entry="' + id + '"]');
    await tap('.shelf-sheet .shelf-picked button.primary');
    await expect('phone ' + name + ': found by search, on a new track', () => engineOf(name), engine);
    await idle();
    await writeNotes(name, entry_.notes);
    await evaluate('import("/jobs.js").then((m) => m.startRender(false))');
    await rendered(name);
    await idle();
    await plays(name, 'phone ' + name + ' from the search');
    await press('Escape', 27);
    await sleep(500);
    await agentUndo();
    await undo();
    await expect('phone ' + name + ': two Undo steps take it back', () => engineOf(name), null);
  }
  await tap(lane('arp') + ' button[aria-pressed]');
  await sleep(600);
  check(await evaluate('document.documentElement.scrollWidth <= 390'), 'nothing is wider than the phone', await evaluate('document.documentElement.scrollWidth'));
  check(!exceptions.length, 'no page exceptions', exceptions.slice(0, 3));
} finally {
  browser?.kill();
  try { await mcp?.close?.(); } catch {}
  try { await studio?.close(); } catch {}
  try { await cleanup(tmp); } catch {}
  if (!home) delete process.env.PAWMUSIC_HOME;
}
assert.deepEqual(failures, [], 'the four string instruments and their controls');
console.log('strings browser: four instruments from shelf and search, every control, desktop and phone');
