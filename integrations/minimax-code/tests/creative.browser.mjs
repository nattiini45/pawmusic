// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/creative.browser.mjs
// The panels of the creative effects in the real Studio, on synthetic MIDI. Every control a person has is moved
// by mouse or keyboard, is one Undo step, and must change the sound: the saved stage is run through the engine
// core in the page before and after, on one fixed test signal. Also: saved settings, the lettered states and
// Undo, Learn finds the controls, the panels fit a phone and take a finger, what drawing costs while playing and
// stopped, and dragging during playback against the same song left alone.
// PARTS=sound,shared,learn,phone,draw,drag narrows the run; TOOLS=paw:chorus the tools.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const PARTS = (process.env.PARTS || 'sound,shared,learn,phone,draw,drag').split(',');
const KINDS = ['chorus', 'ringmod', 'chop', 'filter', 'cabinet', 'media', 'vocoder'];
const only = process.env.TOOLS ? process.env.TOOLS.split(',').map((k) => k.slice(4)) : KINDS;
// Under this two renders count as the same sound.
const SAME_DB = -80;

// What a control needs around it to be heard at all.
const CONTEXT = {
  'chorus.note': { sync: true },
  'chorus.feedback_pct': { mode: 'flanger' },
  'chorus.stages': { mode: 'phaser' },
  'ringmod.rate_hz': { sync: false },
  'ringmod.freq_hz': { mode: 'ring' },
  'ringmod.edge_ms': { shape: 'square' },
  // Rotating moves hits that don't fill every step.
  'chop.rotate': { hits: 5 },
  'chop.seed': { chance_pct: 50 },
  'chop.chance_pct': { pattern: 'stutter' },
  'filter.note': { lfo_oct: 3 },
  'filter.rate_hz': { lfo_oct: 3, sync: false },
  'filter.shape': { lfo_oct: 3 },
  'filter.spread_pct': { lfo_oct: 3 },
  'filter.sync': { lfo_oct: 3, rate_hz: 3 },
  'filter.attack_ms': { env_oct: 4 },
  'filter.release_ms': { env_oct: 4 },
};

// The test signal and the engine core, inside the page. __hear runs the saved chain of a track over the
// signal and says how far the result is from the last one of that track, in dB below full scale.
const PAGE = String.raw`
window.__last = {};
window.__hear = async (track, extra = {}) => {
  const { getJson } = await import('/api.js');
  const { Core, BLOCK } = await import('/core-host.js');
  const { coreBytes } = await import('/core-live.js');
  window.__probe ||= new Core(await coreBytes());
  const core = window.__probe;
  const w = core.w;
  const song = (await getJson('/api/song?id=demo&fresh=1')).song;
  window.__serial = (window.__serial || 0) + 1;
  const chain = (song.tracks[track].fx || []).map((stage, i) => {
    const { notes_from: from, ...rest } = stage;
    return { ...rest, id: 'h' + window.__serial + '_' + i, auto_level: false, ...(extra.notes && stage.fx === 'paw:vocoder' ? { notes: extra.notes } : {}) };
  });
  w.paw_rest();
  const layout = core.load({ bpm: 100, sound: song.sound, tracks: { T: { fx: chain }, K: {} } }, []);
  const output = layout.outputs.findIndex((o) => o.kind === 'post' && o.name === 'T');
  const inT = layout.inputs.findIndex((i) => i.kind === 'track' && i.name === 'T');
  const inK = layout.inputs.findIndex((i) => i.kind === 'track' && i.name === 'K');
  const rate = 48000;
  const length = 6 * rate;
  let seed = 1;
  const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 1073741824 - 1; };
  const saw = (hz, n) => 2 * ((hz * n) / rate % 1) - 1;
  const signal = [new Float32Array(length), new Float32Array(length)];
  const key = new Float32Array(length);
  for (let n = 0; n < length; n += 1) {
    const beat = (n / rate) * (100 / 60);
    const into = (beat % 1) * 0.6;
    const loud = beat % 4 < 3 ? 1 : 0.15;
    const chord = [110, 138.6, 165][Math.floor(beat / 2) % 3];
    const kick = Math.sin(2 * Math.PI * (50 + 90 * Math.exp(-into * 30)) * into) * Math.exp(-into * 14);
    const hiss = beat % 2 > 1.5 ? 0.12 * noise() : 0;
    signal[0][n] = loud * (0.16 * saw(chord, n) + 0.11 * saw(chord * 2.01, n)) + 0.45 * kick + hiss;
    signal[1][n] = loud * (0.14 * saw(chord * 1.004, n) + 0.12 * saw(chord * 1.5, n)) + 0.4 * kick - hiss * 0.7;
    key[n] = 0.3 * saw(98, n) * Math.exp(-((beat * 2) % 1) * 2) + 0.05 * noise();
  }
  const out = new Float32Array(2 * length);
  const late = layout.stem_latency;
  w.paw_seek(0);
  for (let at = 0; at < length + late; at += BLOCK) {
    for (const [index, data] of [[inT, signal], [inK, [key, key]]]) {
      if (index < 0) continue;
      const view = core.view(w.paw_input(index));
      for (let c = 0; c < 2; c += 1) { view[c].fill(0); if (at < length) view[c].set(data[c].subarray(at, at + BLOCK)); }
    }
    w.paw_run();
    const heard = core.view(w.paw_output(output));
    for (let i = 0; i < BLOCK; i += 1) { const to = at + i - late; if (to >= 0 && to < length) { out[2 * to] = heard[0][i]; out[2 * to + 1] = heard[1][i]; } }
  }
  const before = window.__last[track];
  window.__last[track] = out;
  if (!before) return null;
  let most = 0;
  for (let i = 0; i < out.length; i += 1) most = Math.max(most, Math.abs(out[i] - before[i]));
  return most ? 20 * Math.log10(most) : -999;
};
true;
`;

const tmp = await tempDir('paw-creative-');
const dir = join(tmp, 'song');
const dataDir = join(tmp, 'data');
const failures = [];
const exceptions = [];
const report = { cores: cpus().length, sound: {}, draw: {}, drag: {} };
let studio;
let browser;

try {
  const note = (beat, dur, pitch, vel, ch = 0) => ({ beat, dur, pitch, vel, ch, track: 0 });
  const line = Array.from({ length: 16 }, (_, i) => note(i, 0.9, [45, 52, 48, 55][i % 4], 100));
  const synth = { type: 'synth', name: 'saw_lead', preset: null, params: {} };
  await makeSong({ python: findPython(), root: dir, name: 'Creative Checks', bpm: 100, bars: 4,
    tracks: [...KINDS, 'split', 'tune'].map((id) => ({ id, engine: synth, gain_db: -18, notes: line })) });
  studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
  const journalFile = join(dataDir, 'journal', 'demo.jsonl');
  const steps = async () => (existsSync(journalFile) ? (await readFile(journalFile, 'utf8')).split('\n').filter((l) => l.includes('"kind"')).length : 0);
  const info = async () => (await get(studio.base, '/api/tools?id=demo')).data;
  const api = async (ops, target) => {
    const res = await post(studio.base, '/api/tools/edit', { id: 'demo', target, ops, base: (await info()).channels[target].base });
    assert.ok(res.status === 200, JSON.stringify(res.data).slice(0, 400));
  };
  const catalogue = await info();
  for (const id of KINDS) await api([{ op: 'add', tool: 'paw:' + id, id: 'probe' }], 'track:' + id);
  await api([{ op: 'add', tool: 'paw:chorus', id: 'ch' }, { op: 'add', tool: 'paw:filter', id: 'fl', params: { type: 'highpass', sweep_pct: 60 } }], 'track:split');

  const render = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.ok(render.status < 300, JSON.stringify(render.data));
  for (let i = 0; ; i++) {
    const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
    if (jobs.length && jobs.every((job) => job.status !== 'running')) break;
    assert.ok(i < 900, 'render did not finish');
    await sleep(200);
  }

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile'),
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const text of lines) {
      const item = JSON.parse(text);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 60000);
    pending.set(id, (item) => { clearTimeout(timeout); pending.delete(id); if (item.error) reject(new Error(method + ' ' + item.error.message)); else resolve(item.result); });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Performance.enable');
  const run = async (expression) => {
    const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await run('Boolean(' + expression + ')').catch(() => false)) return;
    throw new Error('never: ' + expression + (exceptions.length ? '; the page threw ' + exceptions[0].split('\n').slice(0, 3).join(' ') : ''));
  };
  const mouse = (type, x, y, buttons = 0) => cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1 });
  const click = async ({ x, y }) => { await mouse('mouseMoved', x, y); await mouse('mousePressed', x, y, 1); await mouse('mouseReleased', x, y); };
  const KEYS = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, PageUp: 33, PageDown: 34, Enter: 13, Escape: 27 };
  const press = async (name, repeats = 1) => {
    for (let i = 0; i < repeats; i++) await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: KEYS[name], autoRepeat: i > 0, ...(name === 'Enter' ? { text: '\r' } : {}) });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: KEYS[name] });
  };

  let pane = '#pane-inspector';
  const card = (tool) => pane + ' [data-tool="' + tool + '"]';
  const found = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  // A slider's name sits on its thumb or on the range input the thumb makes.
  const named = '((el) => (el.getAttribute("aria-label") || el.querySelector("input")?.getAttribute("aria-label") || "").split(" › ").at(-1))';
  const all = (selector) => '[...document.querySelectorAll(' + JSON.stringify(selector) + ')]';
  // The middle of an element, scrolled into view.
  const middle = (expression) => run('(() => { const el = ' + expression + '; if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, left: r.x, top: r.y, w: r.width, h: r.height }; })()');
  const openDesk = async () => {
    pane = '#pane-inspector';
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
    await cdp('Page.navigate', { url: studio.base + '/dashboard' });
    await until('document.querySelector("button.track-name") && !document.querySelector("#play").disabled', 60000);
    await sleep(600);
    await run(PAGE);
  };
  const select = async (track, everything) => {
    await run('import("/hooks.js").then(({ hooks }) => hooks.selectTrack(' + JSON.stringify(track) + '))');
    await until(found(pane + ' .paw.ch[data-channel="track:' + track + '"] .tool'));
    await run('(() => { const b = ' + found(pane + ' [aria-label="' + track + ' › All controls"]') + '; if ((b.getAttribute("aria-pressed") === "true") !== ' + everything + ') b.click(); })()');
    await sleep(500);
  };
  // The page's own write, so what is on screen follows.
  const set = async (track, tool, fields) => {
    await run('import("/tools/store.js").then((s) => s.setTool(' + JSON.stringify('track:' + track) + ', ' + JSON.stringify(tool) + ', ' + JSON.stringify(fields) + ')).then(() => true)');
    await sleep(350);
  };
  const hear = (track, extra = {}) => run('__hear(' + JSON.stringify(track) + ', ' + JSON.stringify(extra) + ')');

  /** One gesture: it must be one Undo step and be heard. `act` may try several ways until the song moves. */
  const heard = async (track, name, act, extra = {}) => {
    try {
      await hear(track, extra);
      assert.equal(await hear(track, extra), -999, 'the same stage twice gave two sounds');
      const before = await steps();
      const moved = async (ms) => {
        for (const end = Date.now() + ms; Date.now() < end; await sleep(80)) if ((await steps()) > before) return true;
        return false;
      };
      await act(moved);
      assert.ok(await moved(6000), 'nothing was saved');
      await sleep(450);
      assert.equal(await steps(), before + 1, 'more than one Undo step');
      const db = await hear(track, extra);
      assert.ok(db > SAME_DB, 'the sound stayed the same (' + db.toFixed(0) + ' dB)');
      report.sound[name] = Math.round(db);
    } catch (error) {
      failures.push(name + ': ' + error.message.split('\n')[0]);
      console.log('failed: ' + failures.at(-1));
    }
    if (await run('[...document.querySelectorAll("ui-menu-item")].some((e) => e.getClientRects().length)')) await press('Escape');
    await sleep(120);
  };

  // Ways to move each kind of control.
  const arrows = (expression) => async (moved) => {
    for (const key of ['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft']) {
      await run('(() => { const el = ' + expression + '; el.scrollIntoView({ block: "center" }); el.focus(); })()');
      await press(key, 6);
      if (await moved(900)) return;
    }
  };
  const slide = (expression) => async () => {
    const low = await run('(() => { const t = ' + expression + '; t.scrollIntoView({ block: "center" }); (t.querySelector("input") || t).focus(); const c = t.closest("ui-slider").querySelector("ui-slider-control").getBoundingClientRect(); const r = t.getBoundingClientRect(); return (r.x + r.width / 2 - c.x) / c.width < 0.5; })()');
    await press(low ? 'PageUp' : 'PageDown', 5);
  };
  const tapOn = (expression) => async () => click(await middle(expression));
  // Only the menu's own list is scrolled: scrollIntoView would also scroll the Channel, and the menu follows its key.
  const openMenu = async (trigger, pick) => {
    await run('window.__now = ' + trigger + '.textContent.trim()');
    await click(await middle(trigger));
    await until('[...document.querySelectorAll("ui-menu-item")].some((e) => e.getClientRects().length)', 3000);
    await sleep(300);
    const at = await run('(() => { const items = [...document.querySelectorAll("ui-menu-item")].filter((e) => e.getClientRects().length); const el = ' + pick + ';'
      + ' const list = el.closest("ui-menu-content"); const off = el.getBoundingClientRect().top - list.getBoundingClientRect().top; if (off < 0 || off + el.offsetHeight > list.clientHeight) list.scrollTop += off; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    await click(at);
  };
  const pickOther = (trigger) => async () => openMenu(trigger, 'items[(items.findIndex((e) => e.textContent === window.__now) + 1) % items.length]');
  const choose = (trigger, item) => async () => openMenu(trigger, 'items.find((e) => e.textContent.startsWith(' + JSON.stringify(item) + '))');

  // ---- every control changes the sound ---------------------------------------------
  if (PARTS.includes('sound')) {
    await openDesk();
    for (const kind of KINDS.filter((k) => only.includes(k))) {
      const def = catalogue.tools.find((t) => t.kind === 'paw:' + kind);
      const controls = () => Object.fromEntries(def.controls.map((c) => [c.name, null]));
      const reset = async (params = {}) => set(kind, 'probe', { params: { ...controls(), ...params }, mix: null, scope: null, ranges: null });
      const tool = card('probe');
      // What the panel shows first.
      const modes = { chorus: [{}, { mode: 'flanger' }], ringmod: [{}, { mode: 'ring' }, { sync: false }] }[kind] || [{}];
      for (const mode of modes) {
        await reset(mode);
        await select(kind, false);
        const tag = kind + (Object.keys(mode).length ? ' (' + Object.values(mode)[0] + ')' : '') + ' ';
        const points = await run(all(tool + ' .fx-stage .pt') + '.map((el) => el.dataset.handle)');
        for (const id of points) {
          await reset(mode);
          await heard(kind, tag + 'point ' + id, arrows(found(tool + ' .pt[data-handle="' + id + '"]')));
        }
        const faders = await run(all(tool + ' .fx-mains ui-slider-thumb') + '.length');
        for (let i = 0; i < faders; i += 1) {
          await reset(mode);
          const label = await run(named + '(' + all(tool + ' .fx-mains ui-slider-thumb') + '[' + i + '])');
          await heard(kind, tag + 'fader ' + label, slide(all(tool + ' .fx-mains ui-slider-thumb') + '[' + i + ']'));
        }
        const menus = await run(all(tool + ' .fx-top ui-menu button.mn-trigger, ' + tool + ' .fx-mains ui-menu button.mn-trigger') + '.length');
        for (let i = 0; i < menus; i += 1) {
          await reset(mode);
          const trigger = all(tool + ' .fx-top ui-menu button.mn-trigger, ' + tool + ' .fx-mains ui-menu button.mn-trigger') + '[' + i + ']';
          const label = await run(trigger + '.getAttribute("aria-label")');
          await heard(kind, tag + 'menu ' + label.split(' › ').at(-1).split(':')[0], pickOther(trigger));
        }
        const segs = await run(all(tool + ' .fx-top ui-segmented-control') + '.length');
        for (let i = 0; i < segs; i += 1) {
          await reset(mode);
          const items = all(tool + ' .fx-top ui-segmented-control') + '[' + i + '].querySelectorAll("ui-segmented-control-item:not([data-checked])")';
          await heard(kind, tag + 'keys ' + i, tapOn(items + '[0]'));
        }
        await reset(mode);
        await select(kind, false);
        if (await run('Boolean(' + found(tool + ' .fx-top ui-switch') + ')')) {
          // In time and free must not happen to run at the same speed.
          await set(kind, 'probe', { params: { rate_hz: 2.3 } });
          await heard(kind, tag + 'switch In time', tapOn(found(tool + ' .fx-top ui-switch')));
        }
      }
      if (kind === 'chop') {
        for (const step of [3, 8]) {
          await reset();
          await set(kind, 'probe', { params: { steps: [] } });
          await select(kind, false);
          await heard(kind, 'chop step ' + step + ' tile', tapOn(found(tool + ' .fx-step[data-step="' + step + '"]')));
        }
        await set(kind, 'probe', { params: { steps: (await song()).tracks.chop.fx[0].params?.steps?.map((s) => ({ id: s.id, remove: true })) || [] } });
      }
      // Every row under All controls.
      const rows = [...def.controls.map((c) => ({ ...c })), ...catalogue.standard.filter((c) => c.name === 'mix' || c.name === 'scope').map((c) => ({ ...c, standard: true }))];
      for (const spec of rows) {
        const context = { ...(CONTEXT[kind + '.' + spec.name] || {}) };
        await reset(context);
        // Notes that change are what glide works on.
        const extra = kind === 'vocoder' && spec.name === 'glide_ms' ? { notes: [[0, 1, 45, 100], [1, 1, 57, 100], [2, 1, 50, 100], [3, 1, 62, 100], [4, 2, 45, 100]] } : {};
        await select(kind, true);
        const row = tool + (spec.standard ? ' .all-block.standard' : ' .all-block:not(.standard)') + ' [data-control="' + spec.name + '"]';
        const name = kind + ' all controls ' + spec.name;
        if (spec.scale === 'switch') await heard(kind, name, tapOn(found(row + ' ui-switch')), extra);
        else if (spec.scale === 'choice') {
          if (await run('Boolean(' + found(row + ' button.mn-trigger') + ')')) await heard(kind, name, pickOther(found(row + ' button.mn-trigger')), extra);
          else await heard(kind, name, tapOn(all(row + ' ui-segmented-control-item:not([data-checked])') + '.at(-1)'), extra);
        } else {
          const now = (await song()).tracks[kind].fx[0].params?.[spec.name] ?? spec.default;
          const place = (v) => (spec.scale === 'log' && spec.min > 0 ? Math.log(v / spec.min) / Math.log(spec.max / spec.min) : (v - spec.min) / (spec.max - spec.min));
          const to = place(Number(now)) > 0.5 ? 0.15 : 0.85;
          const raw = spec.scale === 'log' && spec.min > 0 ? spec.min * (spec.max / spec.min) ** to : spec.min + (spec.max - spec.min) * to;
          const step = spec.step || 0.01;
          const text = String(Number((Math.round(raw / step) * step).toFixed(step < 0.1 ? 2 : step < 1 ? 1 : 0)));
          await heard(kind, name, async () => {
            await run('(() => { const input = ' + found(row + ' ui-number-input input') + '; input.scrollIntoView({ block: "center" }); input.focus(); input.select(); })()');
            await cdp('Input.insertText', { text });
            await press('Enter');
          }, extra);
        }
      }
      // Ranges and their picture, on every tool.
      await reset();
      await select(kind, false);
      const settings = found(tool + ' .tool-head [aria-label$="› Settings and more"]');
      await heard(kind, kind + ' menu Work on ranges', choose(settings, 'Work on ranges'));
      const two = [{ id: 'r1', lo_hz: 200, hi_hz: 2000 }, { id: 'r2', lo_hz: 4000, hi_hz: 9000 }];
      for (const id of ['amount0', 'lo0', 'hi0', 'amount1']) {
        await set(kind, 'probe', { ranges: two });
        await select(kind, false);
        const point = found(tool + ' .fx-ranges .pt[data-handle="' + id + '"]');
        // The amount goes down first: it starts at all of it.
        await heard(kind, kind + ' range point ' + id, id.startsWith('amount') ? async () => { await run(point + '.focus()'); await press('ArrowDown', 8); } : arrows(point));
      }
      await set(kind, 'probe', { ranges: two });
      await heard(kind, kind + ' range Solo', tapOn(found(tool + ' .fx-range-row .fx-solo button')));
      await set(kind, 'probe', { ranges: two });
      await heard(kind, kind + ' range Add', tapOn(found(tool + ' [aria-label$="› Add range"]')));
      await set(kind, 'probe', { ranges: two });
      await heard(kind, kind + ' range Remove', tapOn(found(tool + ' [aria-label$="› Range 2 › Remove"]')));
      await set(kind, 'probe', { ranges: two });
      await heard(kind, kind + ' range Whole sound', tapOn(found(tool + ' [aria-label$="› Whole sound"]')));
      await reset();
      console.log(kind + ': ' + Object.keys(report.sound).filter((k) => k.startsWith(kind)).length + ' controls heard, ' + failures.length + ' failures so far');
    }
    // Side by side, and back: the row must sound exactly as it did.
    if (only.length === KINDS.length || process.env.SPLIT) {
      await select('split', false);
      await hear('split');
      assert.equal(await hear('split'), -999, 'the row twice gave two sounds');
      await run('window.__row = window.__last.split');
      const settings = found(card('fl') + ' .tool-head [aria-label$="› Settings and more"]');
      await heard('split', 'side by side', choose(settings, 'Side by side'));
      assert.equal((await song()).tracks.split.fx[1].beside, true, 'the menu did not set them side by side');
      await until('document.querySelectorAll("#pane-inspector .fx-split .tool").length === 2', 5000);
      assert.equal(await run('document.querySelectorAll("#pane-inspector .chain-line .fx-stack span").length'), 2, 'the order line does not stack them');
      await heard('split', 'back in a row', choose(settings, 'Back in a row'));
      assert.equal(await run('(() => { const a = window.__row; const b = window.__last.split; return a.length === b.length && a.every((v, i) => v === b[i]); })()'), true, 'back in a row sounds different');
      assert.equal(await run('document.querySelectorAll("#pane-inspector .fx-split").length'), 0);
    }
    // The check can fail: a note value does nothing while the chorus runs free.
    await select('chorus', false);
    await set('chorus', 'probe', { params: { sync: false, note: '1/4' } });
    await hear('chorus');
    await set('chorus', 'probe', { params: { note: '1/16' } });
    assert.equal(await hear('chorus'), -999, 'the planted control with nothing to do was heard');
    await set('chorus', 'probe', { params: { sync: null, note: null } });
  }

  // ---- saved settings, the lettered states and Undo ---------------------------------
  if (PARTS.includes('shared')) {
    await openDesk();
    let kept = 0;
    const stepped = async (what, before) => {
      for (const end = Date.now() + 8000; (await steps()) <= before; await sleep(80)) assert.ok(Date.now() < end, what + ': nothing was saved');
      await sleep(700);
      assert.equal(await steps(), before + 1, what + ': more than one Undo step');
    };
    for (const kind of KINDS.filter((k) => only.includes(k))) {
      try {
        const spec = catalogue.tools.find((t) => t.kind === 'paw:' + kind).controls.find((c) => c.scale === 'linear' && !c.structural);
        const value = (share) => Math.round(spec.min + share * (spec.max - spec.min));
        const now = async () => (await song()).tracks[kind].fx[0].params?.[spec.name] ?? spec.default;
        const chain = async () => JSON.stringify((await song()).tracks[kind].fx);
        const put = (share) => set(kind, 'probe', { params: { [spec.name]: value(share) } });
        await put(0.3);
        await select(kind, false);
        const more = found(card('probe') + ' .tool-head [aria-label$="› Settings and more"]');
        await choose(more, 'Save these settings')();
        const field = '[...document.querySelectorAll(".paw-dialog .dlg-field")].find((f) => f.querySelector(".dlg-label").textContent === "Name")?.querySelector("input")';
        await until(field);
        await run('(() => { const el = ' + field + '; el.focus(); el.select(); })()');
        await cdp('Input.insertText', { text: 'Mine ' + kind });
        await click(await middle('[...document.querySelectorAll(".paw-dialog button")].find((b) => b.textContent === "Save")'));
        await until('!document.querySelector(".paw-dialog")');
        await put(0.7);
        await select(kind, false);
        let before = await steps();
        await choose(more, 'Mine ' + kind)();
        await stepped('saved settings', before);
        assert.equal(await now(), value(0.3), 'the saved settings did not come back');
        const letter = async (name) => {
          const at = await middle(found(card('probe') + ' ui-segmented-control.quick ui-segmented-control-item[value=' + name + ']'));
          const was = await steps();
          await click(at);
          await stepped('state ' + name, was);
        };
        await letter('B');
        await put(0.8);
        await letter('A');
        assert.equal(await now(), value(0.3), 'state A did not come back');
        await letter('B');
        assert.equal(await now(), value(0.8), 'state B did not come back');
        await select(kind, false);
        const had = await chain();
        before = await steps();
        if (kind === 'chop') await click(await middle(found(card('probe') + ' .fx-step[data-step="3"]')));
        else await arrows(found(card('probe') + ' .fx-stage:not(.fx-ranges) .pt'))(async () => { await sleep(700); return (await steps()) > before; });
        await stepped('a gesture in the picture', before);
        assert.notEqual(await chain(), had, 'the gesture changed nothing');
        await run('document.querySelector("#session-undo").click()');
        for (const end = Date.now() + 8000; (await chain()) !== had; await sleep(100)) assert.ok(Date.now() < end, 'one Undo did not take the gesture back');
        kept += 1;
      } catch (error) {
        failures.push('shared ' + kind + ': ' + error.message.split('\n')[0]);
        console.log('failed: ' + failures.at(-1));
        await press('Escape');
      }
    }
    report.shared = kept + ' panels: saved settings, states A and B, one Undo';
  }

  // ---- Learn Mode finds the controls -----------------------------------------------
  if (PARTS.includes('learn')) {
    await openDesk();
    let seen = 0;
    for (const kind of KINDS.filter((k) => only.includes(k))) {
      await select(kind, false);
      const labels = await run(all(card('probe') + ' .fx-mains ui-slider-thumb') + '.map(' + named + ')');
      // The agent asks for a control by the name the engine gives it.
      const known = catalogue.tools.find((t) => t.kind === 'paw:' + kind).controls.map((c) => c.label);
      for (const control of labels) {
        if (!known.includes(control)) failures.push('Learn ' + kind + ': no control is called ' + control);
        const out = await run('import("/learn-anchors.js").then((a) => { const r = a.resolve({ kind: "inserts", track: ' + JSON.stringify(kind) + ', stage: "probe", control: ' + JSON.stringify(control) + ' }); r.el?.scrollIntoView({ block: "center" }); const again = a.resolve({ kind: "inserts", track: ' + JSON.stringify(kind) + ', stage: "probe", control: ' + JSON.stringify(control) + ' }); return { status: again.status, where: again.where }; })');
        if (out.status !== 'visible' || !String(out.where).endsWith('› ' + control)) failures.push('Learn ' + kind + ' ' + control + ': ' + JSON.stringify(out));
        else seen += 1;
      }
    }
    report.learn = seen + ' controls found';
  }

  // ---- a phone ----------------------------------------------------------------------
  if (PARTS.includes('phone')) {
    for (const kind of KINDS.filter((k) => only.includes(k))) {
      pane = '.paw-sheet';
      await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
      await set(kind, 'probe', { ranges: [{ id: 'r1', lo_hz: 200, hi_hz: 2000 }] }).catch(() => {});
      await cdp('Page.navigate', { url: studio.base + '/dashboard' });
      await until('document.querySelector("button.track-name") && !document.querySelector("#play").disabled', 60000);
      await run('document.querySelector(\'button.track-name[title="Select ' + kind + '"]\').click()');
      await until('document.querySelector(".paw-sheet:not([hidden]) [data-tool=probe]")');
      await sleep(600);
      await run('(() => { const b = document.querySelector(".paw-sheet button.fold[aria-expanded=false]"); if (b) b.click(); })()');
      await set(kind, 'probe', { ranges: [{ id: 'r1', lo_hz: 200, hi_hz: 2000 }] });
      await sleep(900);
      const fit = await run('(() => { const tool = document.querySelector(".paw-sheet [data-tool=probe]"); const box = tool.getBoundingClientRect(); const out = [...tool.querySelectorAll("button, ui-slider, ui-segmented-control, ui-switch, figure, .fx-stage")].filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.right > box.right + 1 || r.left < box.left - 1); });'
        + ' return { wide: document.documentElement.scrollWidth, out: out.map((el) => el.getAttribute("aria-label") || el.className).slice(0, 4) }; })()');
      if (fit.wide > 390) fit.widest = await run('(() => [...document.querySelectorAll("body *")].filter((el) => el.getBoundingClientRect().right > 390.5 && el.getClientRects().length).map((el) => el.tagName + "." + el.className + " " + Math.round(el.getBoundingClientRect().right) + " " + (el.textContent || "").slice(0, 30)).slice(-8))()');
      if (fit.wide > 390 || fit.out.length) failures.push('phone ' + kind + ': ' + JSON.stringify(fit));
      // A finger on a point of the picture, or on a step, is one Undo step.
      const spot = await middle(found('.paw-sheet [data-tool=probe] ' + (kind === 'chop' ? '.fx-step[data-step="3"]' : '.fx-stage:not(.fx-ranges) .pt')));
      const before = await steps();
      const finger = (type, x, y) => cdp('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
      await finger('touchStart', spot.x, spot.y);
      if (kind !== 'chop') for (let i = 1; i <= 8; i += 1) { await finger('touchMove', spot.x + i * (spot.x > 195 ? -7 : 7), spot.y - i * 4); await sleep(16); }
      await finger('touchEnd');
      await sleep(1500);
      if ((await steps()) !== before + 1) failures.push('phone ' + kind + ': a finger made ' + ((await steps()) - before) + ' Undo steps');
      await set(kind, 'probe', { ranges: null });
    }
    report.phone = 'checked at 390x844';
  }

  // ---- what drawing costs -------------------------------------------------------------
  const playing = async (on) => {
    const label = on ? 'Pause' : 'Play';
    if ((await run('document.querySelector("#play").textContent')) !== label) await click(await middle('document.querySelector("#play")'));
    await until('document.querySelector("#play").textContent === "' + label + '"');
    await sleep(on ? 1500 : 800);
  };
  const loop = () => run('(() => { const l = document.querySelector("#loop"); if (!l.checked) l.click(); return true; })()');
  // Main-thread work and picture redraws over a few seconds, per second.
  const cost = async (seconds) => {
    await run('(() => { window.__drawn = 0; window.__steps = 0; if (!window.__counting) { window.__counting = true; const clear = CanvasRenderingContext2D.prototype.clearRect; CanvasRenderingContext2D.prototype.clearRect = function (...a) { if (this.canvas.closest(".fx-stage")) window.__drawn += 1; return clear.apply(this, a); };'
      + ' new MutationObserver((list) => { for (const m of list) if (m.target.classList?.contains("fx-steps")) window.__steps += 1; }).observe(document.body, { childList: true, subtree: true }); } })()');
    const read = async () => Object.fromEntries((await cdp('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const a = await read();
    await sleep(seconds * 1000);
    const b = await read();
    return { main_ms_per_s: Number((((b.TaskDuration - a.TaskDuration) / seconds) * 1000).toFixed(1)), layouts_per_s: Number(((b.LayoutCount - a.LayoutCount) / seconds).toFixed(1)), redraws: await run('window.__drawn + window.__steps') };
  };
  if (PARTS.includes('draw')) {
    await openDesk();
    await loop();
    for (const kind of KINDS.filter((k) => only.includes(k))) {
      await select(kind, false);
      const fold = found(card('probe') + ' button.fold');
      const open = async (want) => { await run('(() => { const b = ' + fold + '; if ((b.getAttribute("aria-expanded") === "true") !== ' + want + ') b.click(); })()'); await sleep(800); };
      const row = {};
      for (const [state, on, want] of [['stopped, open', false, true], ['stopped, folded', false, false], ['playing, folded', true, false], ['playing, open', true, true]]) {
        await open(want);
        await playing(on);
        await run('document.activeElement?.blur()');
        await sleep(700);
        row[state] = await cost(5);
      }
      await playing(false);
      await open(true);
      report.draw[kind] = row;
      console.log(kind + ' ' + JSON.stringify(row));
      if (row['stopped, open'].redraws) failures.push('draw ' + kind + ': redrawn while stopped');
      if (row['playing, folded'].redraws) failures.push('draw ' + kind + ': drawn while folded away');
      // At most one new drawing per stretch of song the picture shows (2.4 s the shortest), in 5 s.
      if (row['playing, open'].redraws > 3) failures.push('draw ' + kind + ': ' + row['playing, open'].redraws + ' redraws in 5 s');
    }
  }

  // ---- dragging while it plays --------------------------------------------------------
  if (PARTS.includes('drag')) {
    await openDesk();
    await set('split', 'ch', { ranges: [{ id: 'r1', lo_hz: 300, hi_hz: 3000 }] });
    await loop();
    await select('split', false);
    await playing(true);
    const lost = () => run('import("/live.js").then(({ live }) => ({ dropouts: live.dropouts, missed: live.missed, counted: Boolean(live.ctx.playbackStats) }))');
    const SECONDS = 24;
    const quiet = async () => {
      const a = await lost();
      await sleep(SECONDS * 1000);
      const b = await lost();
      return { dropouts: b.dropouts - a.dropouts, missed_ms: Math.round((b.missed - a.missed) * 1000), counted_by_chrome: b.counted };
    };
    const dragged = async () => {
      const a = await lost();
      const before = await steps();
      // Where each loss fell: while a hand moved, or after it let go.
      const where = [];
      let gestures = 0;
      // Drags that left their point somewhere else: each of those, and no other, is one Undo step.
      let moved_on = 0;
      const end = Date.now() + SECONDS * 1000;
      const targets = [['split', card('fl') + ' .fx-stage:not(.fx-ranges) .pt'], ['split', card('ch') + ' .fx-ranges .pt'], ['split', card('ch') + ' .fx-stage:not(.fx-ranges) .pt'],
        ['filter', card('probe') + ' .pt'], ['vocoder', card('probe') + ' .pt'], ['cabinet', card('probe') + ' .pt'], ['media', card('probe') + ' .pt'], ['ringmod', card('probe') + ' .pt']];
      let shownTrack = 'split';
      for (let n = 0; Date.now() < end; n += 1) {
        const [track, selector] = targets[n % targets.length];
        if (track !== shownTrack) { await select(track, false); shownTrack = track; }
        const at = await middle(found(selector));
        if (!at) continue;
        const label = () => run(found(selector) + '.getAttribute("aria-label")');
        const middle_of = await run('(() => { const r = ' + found(selector) + '.closest(".fx-stage").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
        const was = await label();
        const start = (await lost()).dropouts;
        await mouse('mouseMoved', at.x, at.y);
        await mouse('mousePressed', at.x, at.y, 1);
        for (let i = 0; i < 90; i += 1) {
          await mouse('mouseMoved', at.x + Math.sin(i / 9) * 60, at.y + Math.sin(i / 5) * 30, 1);
          await sleep(16);
        }
        // End toward the middle of the picture: a point at the end of its range cannot go further out.
        const to = { x: at.x + (at.x > middle_of.x ? -24 : 24), y: at.y + (at.y > middle_of.y ? -12 : 12) };
        await mouse('mouseMoved', to.x, to.y, 1);
        await sleep(50);
        const changed = (await label()) !== was;
        const moved = (await lost()).dropouts;
        await mouse('mouseReleased', to.x, to.y);
        gestures += 1;
        if (changed) moved_on += 1;
        await sleep(200);
        where.push([track + ' ' + (selector.includes('fx-ranges') ? 'range' : 'point'), moved - start, (await lost()).dropouts - moved]);
      }
      for (const until_saved = Date.now() + 10000; Date.now() < until_saved && (await steps()) - before < moved_on; ) await sleep(200);
      await sleep(1000);
      const b = await lost();
      return { dropouts: b.dropouts - a.dropouts, missed_ms: Math.round((b.missed - a.missed) * 1000), gestures, changed: moved_on, undo_steps: (await steps()) - before, where };
    };
    report.drag.left_alone = await quiet();
    report.drag.dragging = await dragged();
    report.drag.left_alone_after = await quiet();
    await playing(false);
    console.log('drag ' + JSON.stringify(report.drag));
    const allowed = Math.max(report.drag.left_alone.dropouts, report.drag.left_alone_after.dropouts);
    if (report.drag.dragging.dropouts > allowed) failures.push('drag: ' + report.drag.dragging.dropouts + ' dropouts while dragging, ' + allowed + ' left alone');
    const { gestures, changed, undo_steps } = report.drag.dragging;
    if (changed !== gestures) failures.push('drag: a drag did not move its point ' + JSON.stringify(report.drag.dragging));
    if (undo_steps !== changed) failures.push('drag: the drags did not reach the song, one Undo step each ' + JSON.stringify(report.drag.dragging));
  }
  for (const text of exceptions) failures.push('the page threw: ' + text.split('\n').slice(0, 2).join(' '));
} finally {
  browser?.kill();
  // A request still on its way when Studio closes would start the engine helper again and keep this process alive.
  await sleep(2000);
  await studio?.close();
  await cleanup(tmp).catch(() => {});
}
if (process.env.REPORT) await writeFile(process.env.REPORT, JSON.stringify(report, null, 2) + '\n');
const levels = Object.values(report.sound);
console.log(JSON.stringify({ cores: report.cores, controls_heard: levels.length, smallest_change_dB: levels.length ? Math.min(...levels) : null, shared: report.shared, learn: report.learn, phone: report.phone, drag: report.drag }));
for (const line of failures) console.log('FAIL ' + line);
assert.equal(failures.length, 0, failures.length + ' checks failed');
