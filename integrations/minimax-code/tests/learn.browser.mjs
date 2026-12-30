// Run explicitly with Node 22+ and Chrome or Edge: node tests/learn.browser.mjs [stills-folder]
// A synthetic song, a real render, and an agent working over the MCP connector (stdio), Studio's HTTP
// routes and the command line while Learn Mode is on. Every animation frame is sampled: Learn may not
// point while Studio is still loading (no song, an empty roll, lanes without their render) or before the
// step's control shows its after-value. LEARN_VIEW=desktop|phone, LEARN_THEME=dark|light,
// LEARN_MOTION=reduce, LEARN_HEADED=1 (a visible window on $DISPLAY, for screen recording).
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const VIEW = process.env.LEARN_VIEW === 'phone' ? 'phone' : 'desktop';
const THEME = process.env.LEARN_THEME === 'light' ? 'light' : 'dark';
const HEADED = process.env.LEARN_HEADED === '1';
const size = VIEW === 'phone' ? { width: 390, height: 844, deviceScaleFactor: HEADED ? 1 : 3, mobile: true } : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };
const stills = process.argv[2] || '';
if (stills) await mkdir(stills, { recursive: true });

// Glasshouse Sketch: 112 BPM, 16 bars. The bass enters at bar 5, the lead at bar 9; keys play A♯3 on bar 3.
const beatsOf = (bar) => (bar - 1) * 4;
const keysNotes = [];
for (let bar = 1; bar <= 16; bar++) for (const [i, pitch] of [58, 62, 65].entries()) keysNotes.push({ beat: beatsOf(bar) + i * 0.5, dur: 1.5, pitch: bar === 3 ? pitch : pitch - (bar % 2 ? 0 : 2), vel: 84, ch: 0, track: 0 });
const tracks = [
  { id: 'drums', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, gain_db: -6, notes: Array.from({ length: 64 }, (_, i) => ({ beat: i, dur: 0.25, pitch: i % 2 ? 38 : 36, vel: 100, ch: 9, track: 0 })) },
  { id: 'bass', engine: { type: 'synth', name: 'sub_bass', preset: null, params: {} }, gain_db: -7, notes: Array.from({ length: 12 }, (_, i) => ({ beat: beatsOf(5 + i), dur: 3.5, pitch: 34, vel: 96, ch: 0, track: 0 })) },
  { id: 'keys', engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, gain_db: -8, notes: keysNotes },
  { id: 'pad', engine: { type: 'synth', name: 'pad', preset: null, params: {} }, gain_db: -12, pan: 0.2, notes: Array.from({ length: 16 }, (_, i) => [58, 62, 65].map((pitch) => ({ beat: beatsOf(1 + i), dur: 4, pitch, vel: 70, ch: 0, track: 0 }))).flat() },
  { id: 'lead', engine: { type: 'synth', name: 'saw', preset: null, params: {} }, gain_db: -10, notes: Array.from({ length: 16 }, (_, i) => ({ beat: beatsOf(9) + i * 2, dur: 1.5, pitch: 70 + (i % 4), vel: 90, ch: 0, track: 0 })) },
];

const python = findPython();
const tmp = await tempDir('paw-learn-');
const dir = join(tmp, 'song');
const dirB = join(tmp, 'song-b');
let studio;
let browser;
let mcp;
const report = { view: VIEW, theme: THEME, motion: process.env.LEARN_MOTION || 'normal', steps: [], checks: {} };
try {
  await makeSong({ python, root: dir, name: 'Glasshouse Sketch', bpm: 112, bars: 16, tracks });
  // A second, shorter song the musician switches to: it shares three track names with the first.
  await makeSong({ python, root: dirB, name: 'Echo Sketch', bpm: 112, bars: 4, tracks: tracks.filter((t) => ['drums', 'keys', 'pad'].includes(t.id)).map((t) => ({ ...t, notes: t.notes.filter((n) => n.beat < 16) })) });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'glass', dir }, { id: 'echo', dir: dirB }] });
  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'learn-check', version: '1' } });
  const tool = async (name, args) => {
    const response = await mcp.request('tools/call', { name, arguments: args });
    const text = response.result?.content?.[0]?.text || '';
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { isError: Boolean(response.result?.isError), data };
  };
  for (const songId of ['glass', 'echo']) {
    const rendered = await tool('studio_render', { songId, tag: 'mix', loudness: false });
    assert.equal(rendered.isError, false, JSON.stringify(rendered.data));
    const job = rendered.data.job?.id || rendered.data.id;
    for (let i = 0; ; i++) {
      const jobs = await tool('studio_jobs', {});
      const list = Array.isArray(jobs.data) ? jobs.data : jobs.data.jobs || [];
      const mine = list.find((item) => item.id === job);
      if (mine?.status === 'done') break;
      assert.ok(!['failed', 'lost'].includes(mine?.status), JSON.stringify(mine));
      assert.ok(i < 600, 'render timed out');
      await sleep(500);
    }
  }
  const songHash = async () => {
    const hash = createHash('sha256').update(await readFile(join(dir, 'song.json')));
    for (const name of (await readdir(join(dir, 'midi'))).sort()) hash.update(name).update(await readFile(join(dir, 'midi', name)));
    return hash.digest('hex').slice(0, 16);
  };

  browser = spawn(exe, [HEADED ? '--kiosk' : '--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile'), ...(HEADED ? ['--window-position=0,0', '--window-size=' + size.width + ',' + size.height] : [])],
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
  const open = (await send('Target.getTargets')).targetInfos.filter((item) => item.type === 'page');
  const targetId = HEADED && open.length ? open[0].targetId : (await send('Target.createTarget', { url: 'about:blank' })).targetId;
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Runtime.enable');
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', size);
  if (VIEW === 'phone') await page('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: THEME }, { name: 'prefers-reduced-motion', value: process.env.LEARN_MOTION === 'reduce' ? 'reduce' : 'no-preference' }] });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, userGesture: true, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 30000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await evaluate(expression)) return;
      await sleep(50);
    }
    throw new Error(expression + ' timed out. ' + JSON.stringify(exceptions));
  };
  const shot = async (name) => {
    if (!stills) return;
    const { data } = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(stills, VIEW + '-' + THEME + '-' + name + '.png'), Buffer.from(data, 'base64'));
  };
  const centre = async (expression) => evaluate('(() => { const el = ' + expression + '; el.scrollIntoView({ block: "nearest", inline: "nearest" }); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()');
  const tap = async (expression) => {
    // Learn may scroll its mark back into view until the musician acts. The press does that for a person;
    // this check scrolls to its target from script first, so it says so before aiming.
    await learnEval('if (!(' + expression + ')?.closest(".learn")) L.userMoved = true; return true;');
    const [x, y] = await centre(expression);
    if (VIEW === 'phone') {
      await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await page('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
  };
  // On a phone, picking a track brings its Channel up as a sheet over the page, and a tap outside it only
  // puts it away: the musician closes it before going on to anything behind it.
  const closeSheet = async () => {
    if (VIEW !== 'phone') return;
    await until("Boolean(document.querySelector('.paw-sheet:not([hidden])'))");
    await sleep(600);
    await tap("document.querySelector('.paw-sheet:not([hidden]) .sheet-close button')");
    await until("!document.querySelector('.paw-sheet:not([hidden])')");
  };
  const key = async (name, modifiers = 0) => {
    const keyCode = { Escape: 27, ArrowLeft: 37, ArrowRight: 39 }[name];
    await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: keyCode, modifiers });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: keyCode, modifiers });
  };
  const press = async (name) => {
    const info = { Enter: { code: 'Enter', keyCode: 13, text: '\r' }, ' ': { code: 'Space', keyCode: 32, text: ' ' } }[name];
    await page('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode, text: info.text, unmodifiedText: info.text });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode });
  };
  const learnEval = (body) => evaluate("(async () => { const { learnForTests: L } = await import('/learn.js'); const { state } = await import('/state.js'); " + body + ' })()');
  // A check's own read of the saved notes is the agent's, so Learn appends it as a new step whenever its
  // next poll runs: going back a fixed number of steps would depend on that timing.
  const backToStep = async (index) => {
    for (let i = 0; i < 40 && !(await learnEval('return L.follow.cursor === L.steps[' + index + '].key;')); i++) {
      await key('ArrowLeft', 1);
      await sleep(150);
    }
  };

  await until("document.querySelectorAll('.lane canvas').length >= 5 && document.querySelector('.learn-switch')", 60000);
  await sleep(600);
  await shot('0-off');
  assert.equal(await evaluate("document.querySelector('.learn-layer, section.learn') === null"), true, 'Learn adds nothing to the page while off');

  // The musician picks keys and sets the roll to pad: Learn must give both back.
  await tap("[...document.querySelectorAll('.track-name')].find((el) => el.textContent.trim() === 'keys')");
  await until("(async () => (await import('/state.js')).state.selected === 'keys')()");
  await closeSheet();
  await evaluate("(() => { const sel = document.getElementById('midi-track'); sel.value = 'pad'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
  await until("(async () => { const { state } = await import('/state.js'); return state.midiTrack === 'pad' && Boolean(state.midi); })()");
  // ...zooms the roll in twice and pans it towards the end, by hand.
  await tap("document.getElementById('roll-zoom-in')");
  await tap("document.getElementById('roll-zoom-in')");
  const [px, py] = await evaluate("(() => { const el = document.getElementById('roll-scroll'); el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return [r.left + r.width * 0.8, r.top + r.height / 2]; })()");
  if (VIEW === 'phone') {
    await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: px, y: py }] });
    await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 });
    await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 });
  }
  await sleep(700);
  const viewNow = "const { roll } = await import('/midi.js'); const z = roll.getZoom(); return { selected: state.selected, roll: state.midiTrack, view: state.view === 'mixer' ? 'mixer' : 'arrangement', y: Math.round(scrollY), maxY: Math.max(0, document.scrollingElement.scrollHeight - innerHeight), zoom: z.zoom, scrollBeat: Math.round(z.scrollBeat * 100) / 100 };";

  // Reaching the Learn switch scrolls the page to the header: that is where the musician is now.
  await tap("document.querySelector('.learn-switch button')");
  await until("document.documentElement.hasAttribute('data-learn') && document.querySelector('section.learn:not([hidden])')");
  await sleep(400);
  const yAtOn = await evaluate('Math.round(scrollY)');
  const focusAtOn = await evaluate("document.activeElement ? (document.activeElement.id || document.activeElement.className || document.activeElement.tagName) : 'none'");
  await shot('1-on-empty');

  // Sample every frame from here on.
  await evaluate(`(async () => {
    const { state } = await import('/state.js');
    const { learnForTests: L } = await import('/learn.js');
    const R = await import('/learn-ready.mjs');
    const A = await import('/learn-anchors.js');
    const { roll } = await import('/midi.js');
    const shown = (el) => Boolean(el) && el.getClientRects().length > 0 && !el.closest('[hidden]') && getComputedStyle(el).visibility !== 'hidden';
    window.__frames = [];
    window.__lensTrail = [];
    const near = (a, b) => typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 1e-6 : JSON.stringify(a) === JSON.stringify(b);
    const sample = () => {
      const layer = document.querySelector('.learn-layer');
      const marks = layer ? [...layer.children].filter((el) => !el.hidden && el.getBoundingClientRect().width > 0).length : 0;
      const card = document.querySelector('.learn-explain[data-anchored]');
      const camera = document.documentElement.hasAttribute('data-learn-camera');
      const pointing = marks > 0 || shown(card) || camera;
      const frame = { t: Math.round(performance.now()), pointing, marks, card: shown(card), camera, step: L.shownKey, waiting: L.waiting || null,
        noSong: shown(document.getElementById('welcome')) || [...document.querySelectorAll('.mixer-empty')].some(shown),
        laneEmpty: [...document.querySelectorAll('.lane-empty')].filter(shown).length, rollEmpty: Boolean(state.midiTrack) && !state.midi, songNull: !state.song, wrong: [] };
      // A close-up must show its control. While its control stays put it may step aside once for
      // the page around it, but never jump far or flip back to a place it left.
      const marks0 = layer ? [...layer.querySelectorAll('.learn-mark')].filter((el) => !el.hidden).map((el) => el.style.translate) : [];
      const lenses = layer ? [...layer.querySelectorAll('.learn-lens')].filter((el) => !el.hidden) : [];
      frame.lenses = lenses.map((el) => el.style.translate);
      frame.markAt = marks0.join(';');
      frame.lensPlace = layer ? [...layer.querySelectorAll('.learn-lens')].map((el) => (el.hidden ? 'H ' : '') + el.dataset.place) : [];
      const showsControl = (lens) => {
        if (lens.querySelector('.learn-lens-canvas')) return true;
        const view = lens.querySelector('.learn-lens-view')?.getBoundingClientRect();
        const focus = lens.querySelector('[data-learn-focus]')?.getBoundingClientRect();
        return Boolean(view && focus && focus.width > 0 && focus.left < view.right && focus.right > view.left && focus.top < view.bottom && focus.bottom > view.top);
      };
      if (lenses.some((el) => !showsControl(el))) frame.wrong.push('empty close-up');
      const last = window.__frames.at(-1);
      if (!last || last.step !== L.shownKey || last.markAt !== frame.markAt) window.__lensTrail = [];
      else if (last.lenses?.length === frame.lenses.length && last.lenses.some((at, i) => at !== frame.lenses[i])) {
        const xy = (at) => at.split(' ').map(parseFloat);
        const far = frame.lenses.some((at, i) => Math.hypot(xy(at)[0] - xy(last.lenses[i])[0], xy(at)[1] - xy(last.lenses[i])[1]) > 40);
        const back = window.__lensTrail.includes(frame.lenses.join(';'));
        if (far || back) { frame.wrong.push(far ? 'close-up jumped' : 'close-up flickered'); frame.lensFrom = last.lenses; }
      }
      if (frame.lenses.length && window.__lensTrail?.at(-1) !== frame.lenses.join(';')) window.__lensTrail?.push(frame.lenses.join(';'));
      if (pointing) {
        const step = L.steps.find((item) => item.key === L.shownKey);
        if (step?.outcome === 'running') frame.wrong.push('running');
        const expects = step ? R.expectations(step) : new Map();
        for (const target of step?.targets || []) {
          const expect = expects.get(JSON.stringify(target));
          if (!expect || R.newestFor(L.steps, target)?.key !== step.key) continue;
          if (expect.path) {
            for (const check of expect.checks) {
              const model = R.valueAt(state.song?.song, check.path);
              if (!near(model, check.after)) frame.wrong.push(target.kind + ' model ' + JSON.stringify(model));
            }
            const found = A.resolve(target);
            if (found.raw && R.judgeControl({ shown: found.raw.value, model: expect.after, step: found.raw.step, min: found.raw.min, kind: target.kind }).state !== 'ready') frame.wrong.push(target.kind + ' control ' + found.raw.value);
          } else if (expect.notes && state.midiTrack === target.track) {
            if (R.judgeNotes({ expect, roll: { loaded: Boolean(state.midi), notes: roll.getNotes() }, fresh: false }).state !== 'ready') frame.wrong.push('notes');
          }
        }
      }
      window.__frames.push(frame);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    return true;
  })()`);

  const stepCount = () => learnEval('return L.steps.length;');
  const shownLatest = (n) => "(async () => { const { learnForTests: L } = await import('/learn.js'); const layer = document.querySelector('.learn-layer'); return L.steps.length === " + n + " && L.shownKey === L.steps.at(-1).key && !L.waiting && Boolean(layer) && [...layer.children].some((el) => !el.hidden); })()";
  // Direct MCP tools write without Studio's server, which can keep serving its cached copy to Studio's
  // reload: then Studio never shows the change, and Learn must say so instead of pointing (direct).
  const unshown = (n) => "(async () => { const { learnForTests: L } = await import('/learn.js'); return L.steps.length === " + n + " && L.follow.cursor === L.steps.at(-1).key && document.querySelector('section.learn').hasAttribute('data-unshown') && !document.querySelector('.learn-layer > :not([hidden])'); })()";
  const agentStep = async (name, label, run, { direct = false } = {}) => {
    const before = await stepCount();
    const startedAt = Date.now();
    const result = await run();
    const called = Date.now();
    await until(direct ? '(async () => (await ' + shownLatest(before + 1) + ') || (await ' + unshown(before + 1) + '))()' : shownLatest(before + 1), 20000).catch(async (error) => {
      const seen = await learnEval("const s = L.steps.at(-1); return { steps: L.steps.length, title: s?.title, waiting: L.waiting, view: state.view, roll: state.midiTrack, status: document.querySelector('.learn-state')?.textContent };");
      throw new Error(error.message.slice(0, 200) + ' ' + JSON.stringify(seen));
    });
    const pointedAfterCallMs = Date.now() - called;
    const t = await learnEval('const s = L.steps.at(-1); return { unshown: document.querySelector("section.learn").hasAttribute("data-unshown"), title: s.title, outcome: s.outcome, surface: s.surface, why: s.why, changes: s.changes.map((c) => c.label + ": " + (c.summary || (c.before + " → " + c.after))), targets: s.targets.map((x) => x.kind) };');
    await sleep(900);
    // No line of the explanation may sit under the strip's foot (its buttons): text is either clear of
    // the foot or scrolled out of its own box.
    t.underFoot = await evaluate("(() => { const foot = document.querySelector('.learn-foot').getBoundingClientRect(); const box = document.querySelector('.learn-explain'); const clip = getComputedStyle(box).overflowY === 'visible' ? document.querySelector('section.learn').getBoundingClientRect() : box.getBoundingClientRect(); const range = document.createRange(); const out = []; const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT); for (let n = walker.nextNode(); n; n = walker.nextNode()) { if (!n.textContent.trim() || n.parentElement.closest('[hidden]')) continue; range.selectNodeContents(n); for (const r of range.getClientRects()) { const top = Math.max(r.top, clip.top); const bottom = Math.min(r.bottom, clip.bottom); if (bottom - top > 1 && bottom > foot.top + 0.5 && top < foot.bottom) out.push(n.textContent.trim().slice(0, 30)); } } return out; })()");
    report.steps.push({ name, label, calledAt: called, callMs: called - startedAt, pointedAfterCallMs, ...t, result: result.isError ? 'error' : 'ok' });
    assert.deepEqual(t.underFoot, [], name + ': explanation text under the foot');
    await shot(name);
    return t;
  };

  // The musician scrolls the page down by hand (a finger above the strip on a phone): that is the place
  // to return to.
  if (VIEW === 'phone') {
    await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y: 420 }] });
    for (let i = 1; i <= 12; i++) {
      await page('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 200, y: 420 - i * 25 }] });
      await sleep(16);
    }
    await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else await page('Input.synthesizeScrollGesture', { x: Math.round(size.width / 2), y: Math.round(size.height / 3), yDistance: -360, gestureSourceType: 'mouse', speed: 1200 });
  // Learn notes a hand scroll a moment after the last wheel or touch event. The checks below drive the
  // roll from script, which is not the musician, so they start only once that note has landed.
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return Boolean(L.mineView) && Math.abs(L.mineView.y - scrollY) < 1; })()");
  const mine = await learnEval(viewNow);
  assert.ok(mine.zoom > 1 && mine.scrollBeat > 0, 'the musician zoomed and panned the roll: ' + JSON.stringify(mine));
  assert.ok(mine.y > yAtOn, 'the musician scrolled the page by hand: ' + yAtOn + ' → ' + mine.y);

  // F1: a note target resolves on its own roll track, never through the musician's roll on another track;
  // the horizontal window decides visibility; and snapshot/restore keeps note selection and focus.
  report.checks.anchors = await learnEval(`
    const A = await import('/learn-anchors.js');
    const { roll, loadMidi } = await import('/midi.js');
    const keep = A.snapshotView();
    const target = { kind: 'notes', track: 'keys', beats: [8, 8.5], pitches: [60, 60], small: true };
    const wrong = A.resolve(target);
    const revealed = A.reveal(wrong);
    const afterReveal = A.snapshotView();
    const wrongKept = afterReveal.midiTrack === keep.midiTrack && Math.abs(afterReveal.roll - keep.roll) < 1e-6;
    await loadMidi('keys');
    roll.setZoom(4);
    roll.setScroll(0);
    const off = A.resolve({ kind: 'notes', track: 'keys', beats: [60, 60.5], pitches: [60, 60], small: true });
    await loadMidi('pad');
    const rollCanvas = document.getElementById('roll');
    const capture = rollCanvas.setPointerCapture;
    const focus = rollCanvas.focus;
    rollCanvas.setPointerCapture = () => {};
    rollCanvas.focus = () => {};
    const box = rollCanvas.getBoundingClientRect();
    roll.setEditable(true);
    rollCanvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: false, button: 0, pointerId: 991, clientX: box.left + 2, clientY: box.top + 2 }));
    const busyDuring = roll.isBusy();
    rollCanvas.dispatchEvent(new PointerEvent('pointercancel', { bubbles: false, pointerId: 991 }));
    const busyAfter = roll.isBusy();
    rollCanvas.setPointerCapture = capture;
    rollCanvas.focus = focus;
    await loadMidi('keys');
    roll.setZoom(4);
    roll.setScroll(0);
    roll.selectAll();
    const picked = roll.getSelected().length;
    document.getElementById('midi-track').focus();
    const snap = A.snapshotView();
    roll.clearSelection();
    roll.setScroll(12);
    document.getElementById('roll-zoom-in').focus();
    await A.restoreView(snap);
    const restored = roll.getSelected().length;
    const active = document.activeElement.id;
    const at = roll.getZoom();
    await A.restoreView(keep);
    return { wrong: wrong.status, wrongRect: Boolean(wrong.rect), revealed: revealed.status, wrongKept, pad: keep.midiTrack, padRoll: keep.roll, afterRoll: afterReveal.roll, off: off.status, offRect: Boolean(off.rect), busyDuring, busyAfter, picked, restored, active, zoom: at.zoom, beat: at.scrollBeat, snapZoom: snap.zoom, snapBeat: snap.roll };
  `);
  assert.equal(report.checks.anchors.wrong, 'needs-track', JSON.stringify(report.checks.anchors));
  assert.equal(report.checks.anchors.wrongRect, false, 'a roll on another track is not evidence for the target');
  assert.notEqual(report.checks.anchors.revealed, 'visible');
  assert.equal(report.checks.anchors.wrongKept, true, 'revealing a note target must not pan the musician roll on another track: ' + JSON.stringify(report.checks.anchors));
  assert.notEqual(report.checks.anchors.off, 'visible', 'a note outside the visible window is not visible');
  assert.equal(report.checks.anchors.offRect, false, 'an off-window note has no clipped visible rect');
  assert.equal(report.checks.anchors.busyDuring, true, 'the roll reports an active pointer gesture: ' + JSON.stringify(report.checks.anchors));
  assert.equal(report.checks.anchors.busyAfter, false, 'the roll reports idle after a canceled gesture: ' + JSON.stringify(report.checks.anchors));
  assert.ok(report.checks.anchors.picked > 0 && report.checks.anchors.restored === report.checks.anchors.picked, 'selection survives snapshot and restore: ' + JSON.stringify(report.checks.anchors));
  assert.equal(report.checks.anchors.active, 'midi-track', 'focus survives snapshot and restore');
  assert.equal(report.checks.anchors.zoom, report.checks.anchors.snapZoom);
  assert.ok(Math.abs(report.checks.anchors.beat - report.checks.anchors.snapBeat) < 1e-6);
  assert.equal(await evaluate('Math.round(scrollY)'), mine.y, 'restoring the musician view returns the page');

  // F4: scrolling a control into view to click an already active view is not the musician moving.
  await tap("document.getElementById('view-arrangement')");
  await sleep(700);
  report.checks.noopView = await learnEval('return { mine: L.mineView ? { y: Math.round(L.mineView.y), roll: L.mineView.midiTrack } : null, now: Math.round(scrollY) };');
  assert.equal(report.checks.noopView.mine?.y, mine.y, 'a no-op view click must not replace the musician view: ' + JSON.stringify(report.checks.noopView));

  // 1. A Studio route through MCP studio_action, with the agent's reason.
  const fader = await agentStep('2-fader', 'keys fader −8 → −11 dB', () => tool('studio_action', { action: 'track.update', args: { id: 'glass', track: 'keys', gain_db: -11 }, why: 'The keys mask the lead, so they sit 3 dB lower.' }));
  assert.equal(fader.title, 'Lowered keys by 3.0 dB');
  // A click on something that is not a track control (here the Arrangement view button) is not the musician
  // picking a track, so the reload having reset the roll to keys must not replace the roll track Back returns to.
  await tap("document.getElementById('view-arrangement')");
  await sleep(700);
  assert.equal(fader.why.kind, 'agent');
  report.checks.motion = await evaluate("({ motion: document.documentElement.dataset.learnMotion, card: getComputedStyle(document.querySelector('.learn-explain')).transitionDuration })");
  if (process.env.LEARN_MOTION === 'reduce') assert.deepEqual(report.checks.motion, { motion: 'instant', card: '0s' });
  // 2. A direct MCP tool (helper write and journal), with no reason given.
  const sends = await agentStep('3-send-linked', 'keys send to room −12 dB', () => tool('studio_set_sends', { songId: 'glass', track: 'keys', sends: { room: -12 } }), { direct: true });
  assert.equal(sends.why.kind, 'general');
  assert.deepEqual(sends.targets, ['send', 'return']);
  // 3. A note edit over Studio's MIDI route: the agent reads the track, then raises the first note of bar 3.
  const readFrom = await stepCount();
  const read = (await tool('studio_action', { action: 'get.midi', args: { id: 'glass', track: 'keys' } })).data;
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.steps.length === " + (readFrom + 1) + " && L.steps.at(-1).outcome === 'read'; })()", 20000);
  const raised = read.to_json.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.start_beat === beatsOf(3) && n.pitch === 58 ? 60 : n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
  const notes = await agentStep('4-notes', 'bar 3 A♯3 → C4', () => tool('studio_action', { action: 'midi', args: { id: 'glass', track: 'keys', notes: raised, cc: read.to_json.cc, wheel: read.to_json.wheel, ticks_per_beat: read.to_json.ticks_per_beat, beforeNotes: read.inspect.note_count }, why: 'Lift the bar 3 keys note so it resolves onto the pad.' }));
  assert.equal(notes.title, 'Raised one keys note a whole step');
  report.checks.notesStep = await learnEval("const layer = document.querySelector('.learn-layer'); return { roll: state.midiTrack, midi: Boolean(state.midi), marks: layer ? [...layer.children].filter((el) => !el.hidden).length : 0, found: (L.lastFound || []).map((item) => item.target.kind + ':' + item.status), where: document.querySelector('.learn-explain')?.innerText || '' };");
  assert.equal(report.checks.notesStep.roll, 'keys', 'the note step opens the roll on its own track: ' + JSON.stringify(report.checks.notesStep));
  assert.ok(report.checks.notesStep.marks > 0, 'the note step highlights the edited note: ' + JSON.stringify(report.checks.notesStep));
  // 4. The command line, with --why.
  const pan = await agentStep('5-pan', 'pad pan R20 → L35', async () => {
    const out = await promisify(execFile)(python, [join(repoRoot, 'Tools/paw.py'), 'session', 'track.update', JSON.stringify({ id: 'glass', track: 'pad', pan: -0.35 }), '--why', 'Open the centre for the lead.'], { env: { ...process.env, PAWMUSIC_STUDIO_DATA: studio.dataDir }, timeout: 30000, windowsHide: true });
    return { isError: false, data: out.stdout };
  });
  assert.equal(pan.surface, 'cli');
  // 5. Absolute gain automation: −11 dB, a ramp in the second half of bar 8, −14 dB from bar 9 to the end.
  const lane = await agentStep('6-automation', 'keys gain lane −11 → −14 dB', () => tool('studio_action', { action: 'track.automation', args: { id: 'glass', track: 'keys', automation: { gain_db: [[7.5, -11], [8, -14], [16, -14]] } }, why: 'Duck the keys under the lead from bar 9.' }));
  assert.match(lane.title, /keys/);
  // 6. A refused call: listed as tried, with no change.
  const before = await stepCount();
  const refused = await tool('studio_set_sends', { songId: 'glass', track: 'nope', sends: { room: -6 } });
  assert.equal(refused.isError, true);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.steps.length === " + (before + 1) + " && L.steps.at(-1).outcome === 'failed'; })()", 20000);
  await sleep(900);
  await shot('7-refused');
  report.checks.refused = await learnEval('const s = L.steps.at(-1); return { title: s.title, outcome: s.outcome, changes: s.changes.length };');
  report.checks.stepTitles = await learnEval('return L.steps.map((s) => s.title);');
  assert.equal(report.checks.stepTitles.length, 7, 'one step per agent call, the read included: ' + JSON.stringify(report.checks.stepTitles));

  // History: step back with the keyboard without touching the song.
  const hashBefore = await songHash();
  for (let i = 0; i < 3; i++) await key('ArrowLeft', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[3].key && !L.waiting; })()");
  // A step that is still settling redraws its card a few times; details opened in that window stay open,
  // on the same button. The card may still be sliding into place, so the tap waits for the button to stop.
  await until("(async () => { const at = () => document.querySelector('.learn-more button').getBoundingClientRect(); const a = at(); await new Promise((r) => setTimeout(r, 150)); const b = at(); return a.x === b.x && a.y === b.y; })()");
  await tap("document.querySelector('.learn-more button')");
  await evaluate("(() => { window.__more = document.querySelector('.learn-more button'); return true; })()");
  await sleep(1800);
  assert.deepEqual(await evaluate("(() => { const now = document.querySelector('.learn-more button'); return { same: now === window.__more, open: now.getAttribute('aria-expanded') }; })()"), { same: true, open: 'true' }, 'a redraw closed the step details the musician opened');
  await tap("document.querySelector('.learn-more button')");
  await until("document.querySelector('.learn-more button').getAttribute('aria-expanded') === 'false'");
  await sleep(1200);
  await shot('8-history');
  // The step's details open in full and end above the sheet's sticky foot.
  await tap("document.querySelector('.learn-more button')");
  await until("document.querySelector('.learn-more button').getAttribute('aria-expanded') === 'true'");
  await evaluate("(() => { const panel = document.querySelector('section.learn'); panel.scrollTop = panel.scrollHeight; const card = document.querySelector('.learn-explain'); card.scrollTop = card.scrollHeight; return true; })()");
  await sleep(500);
  report.checks.details = await evaluate("(() => { const foot = document.querySelector('.learn-foot').getBoundingClientRect(); const rows = [...document.querySelectorAll('.learn-more .learn-row')].map((row) => row.getBoundingClientRect()); const last = rows.at(-1); return { rows: rows.length, lastBottom: Math.round(last.bottom), footTop: Math.round(foot.top), clear: getComputedStyle(document.querySelector('.learn-explain')).position === 'fixed' ? true : last.bottom <= foot.top + 0.5 }; })()");
  await shot('8b-history-details');
  assert.equal(report.checks.details.clear, true, JSON.stringify(report.checks.details));
  await tap("document.querySelector('.learn-more button')");
  // The coverage list opens in the foot; its last line can be reached and the explanation keeps room.
  await tap("document.querySelector('.learn-about button')");
  await sleep(400);
  report.checks.coverage = await evaluate("(() => { const items = document.querySelectorAll('.learn-about li'); const last = items[items.length - 1]; last.scrollIntoView({ block: 'nearest' }); const r = last.getBoundingClientRect(); const sheet = document.querySelector('section.learn').getBoundingClientRect(); return { items: items.length, reachable: r.top >= sheet.top - 0.5 && r.bottom <= sheet.bottom + 0.5 && r.bottom <= innerHeight + 0.5, explainHeight: Math.round(document.querySelector('.learn-explain').getBoundingClientRect().height) }; })()");
  await shot('8c-coverage');
  assert.equal(report.checks.coverage.reachable, true, JSON.stringify(report.checks.coverage));
  assert.ok(report.checks.coverage.explainHeight >= 60, JSON.stringify(report.checks.coverage));
  await tap("document.querySelector('.learn-about button')");
  report.checks.history = { songUnchanged: hashBefore === await songHash(), path: await evaluate('location.pathname') };
  assert.equal(report.checks.history.songUnchanged, true);
  assert.equal(report.checks.history.path, '/dashboard');

  // F2: Alt+ArrowLeft/Right are the promised Previous/Next shortcuts (aria-keyshortcuts). They must work
  // while the roll's scrollbar has keyboard focus, without panning it or changing the URL; plain arrows
  // still pan the roll. The keyboard panning here is only test setup, so the musician's own view is
  // put back afterwards.
  // Stand on the read step first so no lens is on screen while the test pans the roll.
  await key('ArrowLeft', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[2].key && !L.waiting; })()");
  await sleep(300);
  const f2Keep = await learnEval("return { mine: L.mineView ? JSON.parse(JSON.stringify(L.mineView)) : null, chosen: L.chosen, chosenRoll: L.chosenRoll, zoom: (await import('/midi.js')).roll.getZoom() };");
  await learnEval("const { roll } = await import('/midi.js'); if (roll.getZoom().zoom === 1) roll.setZoom(4); roll.setScroll(4); return true;");
  await evaluate("document.getElementById('roll-scroll').focus()");
  const beforeKeys = await learnEval("const { roll } = await import('/midi.js'); return { beat: roll.getZoom().scrollBeat, cursor: L.follow.cursor, prev: L.steps[L.steps.findIndex((s) => s.key === L.follow.cursor) - 1]?.key };");
  await key('ArrowRight');
  await sleep(150);
  const plain = await learnEval("const { roll } = await import('/midi.js'); return { beat: roll.getZoom().scrollBeat, cursor: L.follow.cursor };");
  assert.ok(plain.beat > beforeKeys.beat, 'plain ArrowRight on the roll scrollbar still pans the roll: ' + JSON.stringify({ beforeKeys, plain }));
  assert.equal(plain.cursor, beforeKeys.cursor, 'plain ArrowRight does not step Learn history');
  await key('ArrowLeft', 1);
  await sleep(350);
  const altLeft = await learnEval("const { roll } = await import('/midi.js'); return { beat: roll.getZoom().scrollBeat, cursor: L.follow.cursor, path: location.pathname };");
  report.checks.shortcut = { beforeKeys, afterPlain: plain, altLeft };
  assert.equal(altLeft.cursor, beforeKeys.prev, 'Alt+ArrowLeft is the promised Previous shortcut while the roll scrollbar has focus: ' + JSON.stringify(report.checks.shortcut));
  assert.ok(Math.abs(altLeft.beat - plain.beat) < 1e-6, 'Alt+ArrowLeft does not pan the roll: ' + JSON.stringify(report.checks.shortcut));
  assert.equal(altLeft.path, '/dashboard');
  await key('ArrowRight', 1);
  await sleep(350);
  const altRight = await learnEval("const { roll } = await import('/midi.js'); return { beat: roll.getZoom().scrollBeat, cursor: L.follow.cursor, path: location.pathname };");
  report.checks.shortcut.altRight = altRight;
  assert.equal(altRight.cursor, beforeKeys.cursor, 'Alt+ArrowRight is the promised Next shortcut while the roll scrollbar has focus: ' + JSON.stringify(report.checks.shortcut));
  assert.ok(Math.abs(altRight.beat - plain.beat) < 1e-6, 'Alt+ArrowRight does not pan the roll: ' + JSON.stringify(report.checks.shortcut));
  assert.equal(altRight.path, '/dashboard');
  await learnEval("const { roll } = await import('/midi.js'); const keep = " + JSON.stringify(f2Keep) + "; if (keep.mine) L.mineView = keep.mine; L.chosen = keep.chosen; L.chosenRoll = keep.chosenRoll; roll.setZoom(keep.zoom.zoom); roll.setScroll(keep.zoom.scrollBeat); return true;");
  await key('ArrowRight', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[3].key && !L.waiting; })()");
  await sleep(700);

  // Methods on the fader step: each alone, every pair, all three, none, then Auto again.
  for (let i = 0; i < 3; i++) await key('ArrowLeft', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[0].key && !L.waiting; })()");
  report.checks.methods = [];
  for (const combo of [['frame'], ['tint'], ['zoom'], ['frame', 'tint'], ['frame', 'zoom'], ['tint', 'zoom'], ['frame', 'tint', 'zoom'], []]) {
    for (const method of ['frame', 'tint', 'zoom']) {
      const pressed = await evaluate("document.querySelector('.learn-methods ui-toggle[value=\"" + method + "\"] button').hasAttribute('data-pressed')");
      if (pressed !== combo.includes(method)) await tap("document.querySelector('.learn-methods ui-toggle[value=\"" + method + "\"] button')");
    }
    await sleep(900);
    const seen = await evaluate("(() => ({ framed: document.querySelectorAll('.learn-mark.is-framed:not([hidden])').length, tinted: document.querySelectorAll('.learn-mark.is-tinted:not([hidden])').length, lens: document.querySelectorAll('.learn-lens:not([hidden])').length, camera: document.documentElement.hasAttribute('data-learn-camera'), tags: document.querySelectorAll('.learn-tag:not([hidden])').length }))()");
    report.checks.methods.push({ combo: combo.join('+') || 'none', ...seen });
    if (combo.join() === 'zoom') {
      for (const style of ['lens', 'camera', 'auto']) {
        await tap("document.querySelector('.learn-zoomstyle ui-toggle[value=\"" + style + "\"] button')");
        await sleep(900);
        report.checks.methods.push({ combo: 'zoom:' + style, ...(await evaluate("(() => ({ lens: document.querySelectorAll('.learn-lens:not([hidden])').length, camera: document.documentElement.hasAttribute('data-learn-camera') }))()")) });
        if (style !== 'auto') await shot('9-zoom-' + style);
      }
    }
    if (combo.length !== 1) await shot('9-methods-' + (combo.join('-') || 'none'));
  }
  // Close-up chosen while the camera is zoomed: the view zooms back over half a second, and a close-up
  // placed against the still-moving control would hop from side to side of it. It takes one place.
  await tap("document.querySelector('.learn-methods ui-toggle[value=\"zoom\"] button')");
  await tap("document.querySelector('.learn-zoomstyle ui-toggle[value=\"camera\"] button')");
  await until("document.documentElement.hasAttribute('data-learn-camera')");
  await sleep(900);
  await evaluate(`(() => { window.__places = []; window.__cards = []; window.__watchPlaces = true; const sample = () => { const style = document.querySelector('.learn-explain[data-anchored]')?.style; const at = style && style.getPropertyValue('--learn-card-x') + ' ' + style.getPropertyValue('--learn-card-y'); if (at && window.__cards.at(-1) !== at) window.__cards.push(at); const lens = document.querySelector('.learn-lens:not([hidden])'); if (lens?.dataset.spot) { const r = lens.getBoundingClientRect(); window.__places.push([Math.round(r.left), Math.round(r.top)]); } if (window.__watchPlaces) requestAnimationFrame(sample); }; requestAnimationFrame(sample); return true; })()`);
  await tap("document.querySelector('.learn-zoomstyle ui-toggle[value=\"lens\"] button')");
  await sleep(1500);
  const places = await evaluate('window.__watchPlaces = false; window.__places');
  const settledAt = places.at(-1);
  const strayed = settledAt ? places.filter(([x, y]) => Math.hypot(x - settledAt[0], y - settledAt[1]) > 40) : [];
  report.checks.zoomOutCloseUp = { frames: places.length, settledAt: settledAt || null, strayed: strayed.length, places: [...new Set(strayed.map(String))] };
  assert.ok(places.length > 0, 'a close-up shows after switching from Camera to Close-up');
  assert.equal(strayed.length, 0, 'the close-up hops while the view zooms back: ' + JSON.stringify(report.checks.zoomOutCloseUp));
  // The explanation card is placed around the close-up, so it has to be placed again once that is there.
  const overlap = await evaluate("(() => { const lens = document.querySelector('.learn-lens:not([hidden])').getBoundingClientRect(); const card = document.querySelector('.learn-explain[data-anchored]'); if (!card) return { anchored: false, px: 0 }; const box = card.getBoundingClientRect(); return { anchored: true, px: Math.round(Math.max(0, Math.min(lens.right, box.right) - Math.max(lens.left, box.left)) * Math.max(0, Math.min(lens.bottom, box.bottom) - Math.max(lens.top, box.top))), lens: [lens.left, lens.top].map(Math.round), card: [box.left, box.top].map(Math.round) }; })()");
  overlap.places = await evaluate('window.__cards');
  report.checks.zoomOutCloseUp.card = overlap;
  assert.equal(overlap.px, 0, 'the explanation card lies over the close-up: ' + JSON.stringify(overlap));
  assert.ok(overlap.places.length <= 2, 'the explanation card moves more than once while the view zooms back: ' + JSON.stringify(overlap));
  await tap("document.querySelector('.learn-zoomstyle ui-toggle[value=\"auto\"] button')");
  await tap("document.querySelector('.learn-methods ui-toggle[value=\"zoom\"] button')");
  await sleep(900);
  await tap("document.querySelectorAll('.learn-tools > ui-toggle')[1].querySelector('button')");
  await sleep(600);
  report.checks.autoAgain = await learnEval('return L.auto;');

  // Failure and revisit: a failed roll GET or a failed pending save is one failed attempt, not a
  // permanently missing note. Learn stops requesting while the step stays on screen, preserves the
  // pending notes and save alert, and gives a fresh attempt when the musician revisits or clicks
  // Retry save; the now-available note target is highlighted on that revisit.
  const failKeep = await learnEval("return { mine: L.mineView ? JSON.parse(JSON.stringify(L.mineView)) : null, chosen: L.chosen, chosenRoll: L.chosenRoll, saved: L.saved ? JSON.parse(JSON.stringify(L.saved)) : null };");
  const rollState = "const M = await import('/midi.js'); const roll = M.roll; const pendingSave = M.pendingSave; return { cursor: L.follow.cursor, waiting: L.waiting || null, rollTrack: state.midiTrack, loaded: Boolean(state.midi), marks: document.querySelectorAll('.learn-layer > :not([hidden])').length, found: (L.lastFound || []).map((item) => item.target.kind + ':' + item.status), saveFailed: Boolean(state.saveFailed), pending: Boolean(pendingSave), pendingNotes: pendingSave ? pendingSave.notes.length : null, rollNotes: roll.getNotes().length, alert: document.getElementById('alert').hidden ? '' : document.getElementById('alert').textContent, status: document.getElementById('status').textContent, rollFail: L.rollFail ? { ...L.rollFail } : null };";
  const midiFetches = async () => evaluate("({ total: window.__rollFetches.length, gets: window.__rollFetches.filter((f) => f.method === 'GET' && f.url.includes('/api/midi?') && f.url.includes('track=keys')).length, posts: window.__rollFetches.filter((f) => f.method === 'POST' && f.url.endsWith('/api/midi')).length })");
  await evaluate(`(() => { const orig = window.fetch; window.__rollFetches = []; window.fetch = (...args) => { const url = String(args[0]); if (url.includes('/api/midi')) window.__rollFetches.push({ url, method: args[1]?.method || 'GET', t: Math.round(performance.now()) }); return orig(...args); }; return true; })()`);
  await page('Network.enable');
  for (let i = 0; i < 2; i++) await key('ArrowRight', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[2].key && !L.waiting; })()");
  await sleep(250);
  await learnEval("await (await import('/midi.js')).loadMidi('pad'); return true;");
  await until("(async () => { const { state } = await import('/state.js'); return state.midiTrack === 'pad' && Boolean(state.midi); })()");
  const step3Key = await learnEval("return L.steps[3].key;");
  await page('Network.setBlockedURLs', { urls: ['*/api/midi?*'] });
  await evaluate('window.__rollFetches = []; true');
  await key('ArrowRight', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[3].key; })()");
  await sleep(1400);
  report.checks.failedGet = { ...(await learnEval(rollState)), fetches: await midiFetches() };
  assert.equal(report.checks.failedGet.rollTrack, 'keys');
  assert.equal(report.checks.failedGet.loaded, false);
  assert.equal(report.checks.failedGet.marks, 0);
  assert.equal(report.checks.failedGet.fetches.gets, 1, 'a failed roll GET is bounded to one request while the step stays: ' + JSON.stringify(report.checks.failedGet));
  assert.match(report.checks.failedGet.alert, /notes could not be read/, 'Learn does not overwrite the failed-load alert');
  await page('Network.setBlockedURLs', { urls: [] });
  await key('ArrowLeft', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[2].key; })()");
  await key('ArrowRight', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); const { state } = await import('/state.js'); const layer = document.querySelector('.learn-layer'); return L.follow.cursor === L.steps[3].key && !L.waiting && state.midiTrack === 'keys' && Boolean(state.midi) && (L.lastFound || []).some((item) => item.target.kind === 'notes' && item.status === 'visible') && Boolean(layer) && [...layer.children].some((el) => !el.hidden); })()", 12000);
  await sleep(500);
  report.checks.failedGetRecovered = { ...(await learnEval(rollState)), fetches: await midiFetches() };
  assert.equal(report.checks.failedGetRecovered.rollTrack, 'keys');
  assert.equal(report.checks.failedGetRecovered.loaded, true);
  assert.ok(report.checks.failedGetRecovered.marks > 0);
  assert.ok(report.checks.failedGetRecovered.found.includes('notes:visible'));
  assert.equal(report.checks.failedGetRecovered.fetches.gets, 2, 'revisiting the step makes one fresh GET: ' + JSON.stringify(report.checks.failedGetRecovered));
  assert.equal(report.checks.failedGetRecovered.alert, '', 'a successful roll load clears the stale read-failure alert');

  // A pending note edit whose save failed must stay pending and keep its Retry save alert while
  // Learn's roll load fails, then save on Retry save and highlight when the step is revisited.
  await key('ArrowLeft', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[2].key && !L.waiting; })()");
  await learnEval("await (await import('/midi.js')).loadMidi('pad'); return true;");
  await until("(async () => { const { state } = await import('/state.js'); return state.midiTrack === 'pad' && Boolean(state.midi); })()");
  await page('Network.setBlockedURLs', { urls: ['*/api/midi*'] });
  await evaluate('window.__rollFetches = []; true');
  report.checks.pendingEdit = await learnEval("const M = await import('/midi.js'); const roll = M.roll; const before = roll.getNotes().length; const note = roll.getNotes()[0]; roll.selectNotes([note]); const added = roll.duplicateSelection(); return { before, added, after: roll.getNotes().length, pending: Boolean(M.pendingSave), pendingNotes: M.pendingSave ? M.pendingSave.notes.length : null };");
  assert.ok(report.checks.pendingEdit.added > 0 && report.checks.pendingEdit.pending, JSON.stringify(report.checks.pendingEdit));
  await until("(async () => { const { state } = await import('/state.js'); return state.saveFailed === true; })()", 10000);
  await sleep(300);
  report.checks.failedSave = { ...(await learnEval(rollState)), fetches: await midiFetches() };
  assert.equal(report.checks.failedSave.pending, true);
  assert.equal(report.checks.failedSave.pendingNotes, report.checks.pendingEdit.after);
  assert.equal(report.checks.failedSave.rollNotes, report.checks.pendingEdit.after);
  assert.match(report.checks.failedSave.alert, /could not be saved.*Retry save/);
  assert.equal(report.checks.failedSave.fetches.posts, 1);
  await key('ArrowRight', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[3].key; })()");
  await sleep(1400);
  report.checks.failedSaveStep = { ...(await learnEval(rollState)), fetches: await midiFetches() };
  assert.equal(report.checks.failedSaveStep.rollTrack, 'pad', 'a failed pending save keeps the roll on the musician track');
  assert.equal(report.checks.failedSaveStep.pending, true, 'pending notes survive the failed roll load: ' + JSON.stringify(report.checks.failedSaveStep));
  assert.equal(report.checks.failedSaveStep.pendingNotes, report.checks.pendingEdit.after);
  assert.equal(report.checks.failedSaveStep.rollNotes, report.checks.pendingEdit.after);
  assert.match(report.checks.failedSaveStep.alert, /could not be saved.*Retry save/, 'Learn does not replace the Retry save alert');
  assert.equal(report.checks.failedSaveStep.marks, 0);
  assert.equal(report.checks.failedSaveStep.fetches.posts, 2, 'one debounce failure plus one Learn flush attempt; no retry loop: ' + JSON.stringify(report.checks.failedSaveStep.fetches));
  assert.equal(report.checks.failedSaveStep.fetches.gets, 0, 'the roll GET is not sent while the pending save fails');
  await page('Network.setBlockedURLs', { urls: [] });
  await tap("document.getElementById('retry-save')");
  await until("(async () => { const { state } = await import('/state.js'); const { pendingSave } = await import('/midi.js'); return state.saveFailed === false && !pendingSave; })()", 10000);
  await sleep(900);
  const savedPad = await (await studio.fetch(studio.base + '/api/midi?id=glass&track=pad&fresh=1')).json();
  report.checks.retrySave = { ...(await learnEval(rollState)), fetches: await midiFetches(), savedNotes: savedPad.to_json.notes.length };
  assert.equal(report.checks.retrySave.pending, false);
  assert.equal(report.checks.retrySave.saveFailed, false);
  assert.equal(report.checks.retrySave.savedNotes, report.checks.pendingEdit.after, 'Retry save wrote the pending notes');
  await backToStep(2);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[2].key; })()");
  await key('ArrowRight', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); const { state } = await import('/state.js'); const layer = document.querySelector('.learn-layer'); return L.follow.cursor === " + JSON.stringify(step3Key) + " && !L.waiting && state.midiTrack === 'keys' && Boolean(state.midi) && (L.lastFound || []).some((item) => item.target.kind === 'notes' && item.status === 'visible') && Boolean(layer) && [...layer.children].some((el) => !el.hidden); })()", 12000);
  await sleep(500);
  report.checks.failedSaveRecovered = { ...(await learnEval(rollState)), fetches: await midiFetches() };
  assert.equal(report.checks.failedSaveRecovered.rollTrack, 'keys');
  assert.equal(report.checks.failedSaveRecovered.loaded, true);
  assert.ok(report.checks.failedSaveRecovered.marks > 0);
  assert.ok(report.checks.failedSaveRecovered.found.includes('notes:visible'));
  // Keyboard Retry save: Enter and Space on the focused button, with no pointer event and no later
  // input, must clear the failed load and resume highlighting the step's note target on its own.
  const keyboardRetry = async (name, label) => {
    await backToStep(2);
    await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[2].key && !L.waiting; })()");
    await learnEval("await (await import('/midi.js')).loadMidi('pad'); return true;");
    await until("(async () => { const { state } = await import('/state.js'); return state.midiTrack === 'pad' && Boolean(state.midi); })()");
    await page('Network.setBlockedURLs', { urls: ['*/api/midi*'] });
    await evaluate('window.__rollFetches = []; true');
    const edit = await learnEval("const M = await import('/midi.js'); const roll = M.roll; const before = roll.getNotes().length; roll.selectNotes([roll.getNotes()[0]]); const added = roll.duplicateSelection(); return { before, added, after: roll.getNotes().length, pendingNotes: M.pendingSave ? M.pendingSave.notes.length : null };");
    assert.ok(edit.added > 0 && edit.pendingNotes === edit.after, label + ': the edit is pending: ' + JSON.stringify(edit));
    await until("(async () => { const { state } = await import('/state.js'); return state.saveFailed === true; })()", 10000);
    await key('ArrowRight', 1);
    await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[3].key; })()");
    await sleep(1400);
    const blocked = await learnEval(rollState);
    assert.equal(blocked.rollTrack, 'pad', label + ': the roll stays on the musician track');
    assert.equal(blocked.pending, true);
    assert.equal(blocked.marks, 0);
    assert.ok(blocked.rollFail && blocked.rollFail.track === 'keys', label + ': the failed load waits for a retry: ' + JSON.stringify(blocked));
    await learnEval("L.follow = { ...L.follow, following: true }; L.ui.follow.pressed = true; return true;");
    await page('Network.setBlockedURLs', { urls: [] });
    await evaluate('window.__rollFetches = []; true');
    await evaluate("document.getElementById('retry-save').focus(); true");
    const focused = await evaluate('document.activeElement?.id || null');
    assert.equal(focused, 'retry-save', label + ': Retry save has keyboard focus');
    await press(name);
    await until("(async () => { const { state } = await import('/state.js'); const M = await import('/midi.js'); return state.saveFailed === false && !M.pendingSave && /^Notes saved/.test(document.getElementById('status').textContent); })()", 10000);
    await until("(async () => { const { learnForTests: L } = await import('/learn.js'); const { state } = await import('/state.js'); const layer = document.querySelector('.learn-layer'); return L.follow.cursor === " + JSON.stringify(step3Key) + " && !L.waiting && !L.rollFail && state.midiTrack === 'keys' && Boolean(state.midi) && (L.lastFound || []).some((item) => item.target.kind === 'notes' && item.status === 'visible') && Boolean(layer) && [...layer.children].some((el) => !el.hidden); })()", 12000);
    await sleep(300);
    // Learn's state is read before the check reads the saved notes: that read is the agent's, so Learn
    // shows it as a new step, which marks nothing.
    const shown = { ...(await learnEval(rollState)), fetches: await midiFetches() };
    const saved = await (await studio.fetch(studio.base + '/api/midi?id=glass&track=pad&fresh=1')).json();
    const done = { ...shown, savedNotes: saved.to_json.notes.length };
    report.checks['keyboardRetry' + label] = done;
    assert.equal(done.saveFailed, false);
    assert.equal(done.pending, false);
    assert.equal(done.savedNotes, edit.after, label + ': Retry save wrote the pending notes');
    assert.equal(done.rollTrack, 'keys', label + ': Learn opens the step roll after Retry save');
    assert.equal(done.loaded, true);
    assert.equal(done.waiting, null, label + ': Learn is no longer waiting after Retry save: ' + JSON.stringify(done));
    assert.equal(done.rollFail, null);
    assert.ok(done.marks > 0, label + ': Learn resumed highlighting without another input: ' + JSON.stringify(done));
    assert.ok(done.found.includes('notes:visible'), label + ': the note target is highlighted: ' + JSON.stringify(done));
    assert.equal(done.fetches.posts, 1, label + ': one save for the Retry save click, no repeat: ' + JSON.stringify(done.fetches));
    assert.equal(done.fetches.gets, 1, label + ': one roll read for the recovered step: ' + JSON.stringify(done.fetches));
  };
  await keyboardRetry('Enter', 'Enter');
  await keyboardRetry(' ', 'Space');
  // Paused Learn: Retry save still saves the pending notes, but does not reveal past Pause or move
  // the musician's view, selected track or roll.
  await evaluate("[...document.querySelectorAll('.learn-btn')].find((el) => el.textContent.trim() === 'Follow agent').focus(); true");
  await press('Enter');
  await until("(async () => (await import('/learn.js')).learnForTests.follow.following === false)()");
  await backToStep(2);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[2].key; })()");
  await tap("[...document.querySelectorAll('.track-name')].find((el) => el.textContent.trim() === 'drums')");
  await until("(async () => (await import('/state.js')).state.selected === 'drums')()");
  await closeSheet();
  await learnEval("await (await import('/midi.js')).loadMidi('pad'); return true;");
  await until("(async () => { const { state } = await import('/state.js'); return state.midiTrack === 'pad' && Boolean(state.midi); })()");
  await page('Network.setBlockedURLs', { urls: ['*/api/midi*'] });
  await evaluate('window.__rollFetches = []; true');
  const pausedEdit = await learnEval("const M = await import('/midi.js'); const roll = M.roll; const before = roll.getNotes().length; roll.selectNotes([roll.getNotes()[0]]); const added = roll.duplicateSelection(); return { before, added, after: roll.getNotes().length, pendingNotes: M.pendingSave ? M.pendingSave.notes.length : null };");
  assert.ok(pausedEdit.added > 0 && pausedEdit.pendingNotes === pausedEdit.after, 'the paused edit is pending: ' + JSON.stringify(pausedEdit));
  await until("(async () => { const { state } = await import('/state.js'); return state.saveFailed === true; })()", 10000);
  await key('ArrowRight', 1);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.follow.cursor === L.steps[3].key; })()");
  await sleep(900);
  const pausedState = "const M = await import('/midi.js'); const z = M.roll.getZoom(); return { selected: state.selected, rollTrack: state.midiTrack, view: state.view === 'mixer' ? 'mixer' : 'arrangement', y: Math.round(scrollY), maxY: Math.max(0, document.scrollingElement.scrollHeight - innerHeight), zoom: z.zoom, scrollBeat: Math.round(z.scrollBeat * 100) / 100, following: L.follow.following, shown: L.follow.shown, marks: document.querySelectorAll('.learn-layer > :not([hidden])').length, loaded: Boolean(state.midi), alert: document.getElementById('alert').hidden ? '' : document.getElementById('alert').textContent, pending: Boolean(M.pendingSave), saveFailed: Boolean(state.saveFailed), waiting: L.waiting || null };";
  await evaluate("document.getElementById('retry-save').focus(); true");
  await sleep(200);
  assert.equal(await evaluate("document.activeElement?.id || null"), 'retry-save', 'Retry save has keyboard focus');
  const pausedBefore = await learnEval(pausedState);
  assert.equal(pausedBefore.following, false, 'Learn is paused: ' + JSON.stringify(pausedBefore));
  assert.equal(pausedBefore.selected, 'drums');
  assert.equal(pausedBefore.rollTrack, 'pad');
  await page('Network.setBlockedURLs', { urls: [] });
  await evaluate('window.__rollFetches = []; true');
  await press('Enter');
  await until("(async () => { const { state } = await import('/state.js'); const M = await import('/midi.js'); return state.saveFailed === false && !M.pendingSave && /^Notes saved/.test(document.getElementById('status').textContent); })()", 10000);
  await sleep(900);
  const savedPaused = await (await studio.fetch(studio.base + '/api/midi?id=glass&track=pad&fresh=1')).json();
  const pausedAfter = await learnEval(pausedState);
  report.checks.pausedRetry = { before: pausedBefore, after: pausedAfter, fetches: await midiFetches(), savedNotes: savedPaused.to_json.notes.length };
  assert.equal(pausedAfter.pending, false);
  assert.equal(pausedAfter.saveFailed, false);
  assert.equal(report.checks.pausedRetry.savedNotes, pausedEdit.after, 'paused Retry save wrote the pending notes');
  assert.equal(pausedAfter.following, false);
  assert.equal(pausedAfter.rollTrack, 'pad', 'paused Retry save does not switch the roll: ' + JSON.stringify(pausedAfter));
  assert.equal(pausedAfter.loaded, true);
  assert.equal(pausedAfter.selected, 'drums', 'paused Retry save does not change the selected track: ' + JSON.stringify(pausedAfter));
  assert.equal(pausedAfter.view, pausedBefore.view, 'paused Retry save does not change the view');
  assert.equal(pausedAfter.zoom, pausedBefore.zoom, 'paused Retry save does not change the roll zoom');
  assert.ok(Math.abs(pausedAfter.scrollBeat - pausedBefore.scrollBeat) < 0.05, 'paused Retry save does not pan the roll: ' + pausedAfter.scrollBeat + ' vs ' + pausedBefore.scrollBeat);
  assert.ok(Math.abs(pausedAfter.y - pausedBefore.y) <= 40, 'paused Retry save does not scroll the page beyond the alert closing: ' + pausedAfter.y + ' vs ' + pausedBefore.y);
  assert.equal(pausedAfter.marks, 0, 'paused Retry save does not reveal or mark the step: ' + JSON.stringify(pausedAfter));
  await learnEval("const keep = " + JSON.stringify(failKeep) + "; if (keep.mine) L.mineView = keep.mine; L.chosen = keep.chosen; L.chosenRoll = keep.chosenRoll; if (keep.saved) L.saved = keep.saved; return true;");
  await sleep(300);

  // Back to my view: the musician's track, roll track, roll zoom and pan, and page scroll, as they left
  // them before the agent's edits made Studio reload (which on its own resets all of them).
  await key('Escape');
  await sleep(2000);
  report.checks.restored = { mine, now: await learnEval(viewNow), marks: await evaluate("document.querySelectorAll('.learn-layer > :not([hidden])').length"), focus: await evaluate("document.activeElement ? (document.activeElement.id || document.activeElement.className || document.activeElement.tagName) : 'none'") };
  await shot('10-back');
  const { now } = report.checks.restored;
  assert.equal(now.selected, 'keys');
  assert.equal(now.roll, 'pad');
  assert.equal(now.view, mine.view);
  assert.equal(now.zoom, mine.zoom, 'roll zoom');
  assert.ok(Math.abs(now.scrollBeat - mine.scrollBeat) < 0.05, 'roll pan ' + now.scrollBeat + ' vs ' + mine.scrollBeat);
  assert.equal(now.y, Math.min(mine.y, now.maxY), 'page scroll');
  assert.equal(report.checks.restored.marks, 0);
  assert.equal(report.checks.restored.focus, focusAtOn, 'focus returns to where the musician had it');

  // Another song: Back to my view must not carry the first song's zoom, pan or tracks into it.
  await evaluate("(async () => { const { loadSong } = await import('/song.js'); return loadSong('echo'); })()");
  await until("(async () => { const { state } = await import('/state.js'); return state.songId === 'echo' && Boolean(state.song) && document.querySelectorAll('.lane canvas').length >= 3; })()", 30000);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); return L.song === 'echo' && L.steps.length === 0; })()");
  // Back to my view paused following; the musician follows the agent again.
  if (!(await learnEval('return L.follow.following;'))) await tap("[...document.querySelectorAll('.learn-btn')].find((el) => el.textContent.trim() === 'Follow agent')");
  await until("(async () => (await import('/learn.js')).learnForTests.follow.following)()");
  await sleep(900);
  const fresh = await learnEval(viewNow);
  await agentStep('10b-other-song', 'echo drums fader −6 → −9 dB', () => tool('studio_action', { action: 'track.update', args: { id: 'echo', track: 'drums', gain_db: -9 } }));
  await key('Escape');
  await sleep(2000);
  report.checks.otherSong = { fresh, now: await learnEval(viewNow), songId: await learnEval('return state.songId;') };
  await shot('10c-other-song-back');
  assert.equal(report.checks.otherSong.songId, 'echo');
  assert.equal(report.checks.otherSong.now.zoom, fresh.zoom, 'other song roll zoom');
  assert.ok(Math.abs(report.checks.otherSong.now.scrollBeat - fresh.scrollBeat) < 0.05, 'other song roll pan ' + report.checks.otherSong.now.scrollBeat);
  assert.notEqual(report.checks.otherSong.now.roll, 'pad', 'other song roll track came from the first song: ' + JSON.stringify(report.checks.otherSong));

  // A track picked through the mixer's strip name is the musician's pick, even after Learn has already
  // moved the page once: the next reload's reset to the first track must not replace it when Back returns.
  await agentStep('10d-mixer-first', 'echo keys fader −8 → −11 dB', () => tool('studio_action', { action: 'track.update', args: { id: 'echo', track: 'keys', gain_db: -11 }, why: 'The keys mask the echo lead, so they sit 3 dB lower.' }));
  await tap("document.getElementById('view-mixer')");
  // The strips exist in the hidden Mixer too: the view has to be showing before one can be tapped.
  await until("(async () => (await import('/state.js')).state.view === 'mixer' && [...document.querySelectorAll('.strip-name')].some((el) => el.textContent.trim() === 'pad'))()", 30000);
  await sleep(300);
  await tap("[...document.querySelectorAll('.strip-name')].find((el) => el.textContent.trim() === 'pad')");
  await until("(async () => (await import('/state.js')).state.selected === 'pad')()");
  // The pick stays once the tap is over: Learn must not take the strip back.
  await sleep(1500);
  assert.equal(await learnEval('return state.selected;'), 'pad', 'Learn takes back a track tapped in the Mixer');
  await tap("document.getElementById('view-arrangement')");
  await sleep(400);
  await agentStep('10e-mixer-pick', 'echo keys fader −11 → −14 dB', () => tool('studio_action', { action: 'track.update', args: { id: 'echo', track: 'keys', gain_db: -14 }, why: 'Pull the keys another 3 dB under the lead.' }));
  await key('Escape');
  await sleep(2000);
  report.checks.mixerPick = { now: await learnEval(viewNow) };
  await shot('10f-mixer-pick-back');
  assert.equal(report.checks.mixerPick.now.selected, 'pad', 'a mixer track pick is returned: ' + JSON.stringify(report.checks.mixerPick.now));

  // Off: Learn drops its record and its flag; a later agent edit is not recorded.
  await tap("document.querySelector('.learn-switch button')");
  await until("!document.documentElement.hasAttribute('data-learn')");
  report.checks.off = { flag: existsSync(join(studio.dataDir, 'learn', 'on')), panelHidden: await evaluate("document.querySelector('section.learn').hidden"), marks: await evaluate("document.querySelectorAll('.learn-layer > :not([hidden])').length") };
  await tool('studio_action', { action: 'track.update', args: { id: 'glass', track: 'bass', gain_db: -8 } });
  await sleep(1500);
  report.checks.off.stepsAfter = await stepCount();
  assert.equal(report.checks.off.flag, false);
  assert.equal(report.checks.off.marks, 0);
  assert.equal(report.checks.off.stepsAfter, 0);
  await shot('11-off-again');

  const frames = await evaluate('window.__frames');
  const bad = frames.filter((f) => f.wrong.some((what) => what.includes('close-up')) || f.pointing && (f.noSong || f.laneEmpty > 0 || f.rollEmpty || f.songNull || f.wrong.length));
  report.checks.frames = { sampled: frames.length, pointing: frames.filter((f) => f.pointing).length, waiting: frames.filter((f) => f.waiting).length,
    transient: { noSong: frames.filter((f) => f.noSong).length, laneEmpty: frames.filter((f) => f.laneEmpty).length, rollEmpty: frames.filter((f) => f.rollEmpty).length },
    violations: bad.length, firstViolations: bad.slice(0, 8) };
  report.exceptions = exceptions.map((item) => item.exception?.description || item.text);
  if (stills) await writeFile(join(stills, VIEW + '-' + THEME + '-frames.json'), JSON.stringify(frames));
  if (stills) await writeFile(join(stills, VIEW + '-' + THEME + '-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ steps: report.steps.map((s) => [s.name, s.title, s.pointedAfterCallMs]), checks: { ...report.checks, frames: { ...report.checks.frames, firstViolations: report.checks.frames.firstViolations.slice(0, 3) } } }, null, 1));
  assert.equal(bad.length, 0, 'Learn pointed during a reload or before the after-value showed: ' + JSON.stringify(bad.slice(0, 4)));
  assert.equal(exceptions.length, 0, JSON.stringify(report.exceptions));
  await send('Browser.close').catch(() => {});
} catch (error) {
  process.exitCode = 1;
  console.error(error);
} finally {
  await mcp?.close?.();
  if (browser && browser.exitCode === null) {
    const gone = new Promise((resolve) => browser.once('exit', resolve));
    browser.kill();
    await gone;
  }
  if (studio) await studio.close();
  await cleanup(tmp).catch(() => {});
}
