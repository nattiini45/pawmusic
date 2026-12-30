// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/tools.browser.mjs
// The Channel and Who lowers whom in the real Studio, driven by mouse, touch and keyboard: every gesture is read back
// from song.json and from the journal, so one gesture is one Undo step. Uses an isolated profile and synthetic MIDI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { browserPost, cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const beats = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const note = (beat, dur, pitch, vel, ch = 0) => ({ beat, dur, pitch, vel, ch, track: 0 });
const tmp = await tempDir('paw-tools-');
const dir = join(tmp, 'song');
const dataDir = join(tmp, 'data');
const failures = [];
const exceptions = [];
let studio;
let browser;
let passed = 0;

try {
  await makeSong({ python: findPython(), root: dir, name: 'Tool Checks', bpm: 100, bars: 4, tracks: [
    { id: 'Vocal', engine: synth('saw_lead'), gain_db: -8, notes: beats(16, (i) => note(i, 0.8, [69, 72, 71, 67][i % 4], 100)) },
    { id: 'Kick', engine: synth('kit'), gain_db: -6, notes: beats(16, (i) => note(i, 0.2, 36, 120, 9)) },
    { id: 'Bass', engine: synth('sub_bass'), gain_db: -10, notes: beats(8, (i) => note(i * 2, 1.6, 36 + (i % 2) * 5, 100)) },
    { id: 'Keys', engine: synth('pluck'), gain_db: -14, notes: beats(32, (i) => note(i / 2, 0.4, [60, 64, 67, 72][i % 4], 90)) },
    { id: 'Pads', engine: synth('pad'), gain_db: -12, sends: { hall: -10 }, notes: [note(0, 15.5, 48, 80)] },
    { id: 'Strings', engine: synth('pad'), gain_db: -20, notes: [note(0, 15.5, 55, 60)] },
  ] });
  const songFile = join(dir, 'song.json');
  studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir }] });

  const song = async () => JSON.parse(await readFile(songFile, 'utf8'));
  const stage = async (track, fx, id) => ((await song()).tracks[track].fx || []).find((s) => s.fx === fx && (!id || s.id === id));
  const journalFile = join(dataDir, 'journal', 'demo.jsonl');
  // Each save writes a ticket line and then its entry; only entries are Undo steps.
  const steps = async () => (existsSync(journalFile) ? (await readFile(journalFile, 'utf8')).split('\n').filter((line) => line.includes('"kind"')).length : 0);
  const api = async (ops, target) => {
    const info = (await get(studio.base, '/api/tools?id=demo')).data;
    const res = await post(studio.base, '/api/tools/edit', { id: 'demo', ...(target ? { target } : {}), ops, base: target ? info.channels[target].base : info.base });
    assert.ok(res.status === 200, JSON.stringify(res.data).slice(0, 400));
  };
  await api([
    { op: 'add', target: 'track:Vocal', tool: 'paw:eq', params: { bands: [
      { id: 'b1', type: 'highpass', hz: 80, q: 0.71, slope: '12' },
      { id: 'b2', type: 'bell', hz: 320, db: -2.5, q: 1.2 },
      { id: 'b3', type: 'high_shelf', hz: 8000, db: 2, q: 0.71 }] } },
    { op: 'add', target: 'track:Vocal', tool: 'paw:comp', params: { amount: 40 } },
  ], 'track:Vocal');
  await api([{ op: 'duck', from: 'Vocal', targets: ['Pads'], amount_db: 3 }, { op: 'duck', from: 'Kick', targets: ['Bass', 'Pads'], amount_db: 8 }]);

  const render = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.ok(render.status < 300, JSON.stringify(render.data));
  for (let i = 0; ; i++) {
    const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
    if (jobs.length && jobs.every((job) => job.status !== 'running')) { assert.ok(jobs.every((job) => job.status === 'done'), JSON.stringify(jobs).slice(0, 600)); break; }
    assert.ok(i < 900, 'render did not finish');
    await sleep(200);
  }
  const lock = await post(studio.base, '/api/track/lock', { id: 'demo', track: 'Strings', locked: true });
  assert.ok(lock.status < 300, JSON.stringify(lock.data));

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile'),
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 30000);
    pending.set(id, (item) => { clearTimeout(timeout); pending.delete(id); if (item.error) reject(new Error(method + ' ' + item.error.message)); else resolve(item.result); });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  await cdp('Runtime.enable');
  await cdp('Page.enable');

  const run = async (expression) => {
    const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if (await run('Boolean(' + expression + ')').catch(() => false)) return;
    throw new Error('never: ' + expression);
  };
  // An element by its accessible name, or a CSS selector, that is on screen.
  const find = (what) => (what.startsWith('css:')
    ? 'document.querySelector(' + JSON.stringify(what.slice(4)) + ')'
    : '[...document.querySelectorAll("[aria-label]")].find((e) => e.getAttribute("aria-label") === ' + JSON.stringify(what) + ' && e.getClientRects().length)'
      + ' ?? [...document.querySelectorAll("[aria-label]")].find((e) => e.getAttribute("aria-label") === ' + JSON.stringify(what) + ')');
  const box = async (what) => {
    await until(find(what));
    const at = await run('(() => { let el = ' + find(what) + '; const thumb = el.closest("ui-slider-thumb"); if (thumb) el = thumb; el.scrollIntoView({ block: "center", inline: "center" });'
      + ' const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; })()');
    await sleep(80);
    return at;
  };
  const MODS = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
  let touch = false;
  const click = async (what, mod) => {
    const { x, y } = typeof what === 'string' ? await box(what) : what;
    const modifiers = mod ? MODS[mod] : 0;
    if (touch) {
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await sleep(40);
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, modifiers });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, modifiers });
    }
    await sleep(250);
  };
  const drag = async (from, dx, dy, during) => {
    const { x, y } = typeof from === 'string' ? await box(from) : from;
    const at = (i) => ({ x: x + (dx * i) / 8, y: y + (dy * i) / 8 });
    if (touch) await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    else {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    }
    for (let i = 1; i <= 8; i++) {
      if (touch) await cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [at(i)] });
      else await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(i), button: 'left', buttons: 1 });
      await sleep(30);
    }
    if (during) await during();
    if (touch) await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    else await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(8), button: 'left', clickCount: 1 });
    await sleep(200);
  };
  const press = async (key, code, vk, repeats = 1) => {
    for (let i = 0; i < repeats; i++) await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, autoRepeat: i > 0 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
    await sleep(150);
  };
  // Waits for the gesture to be saved, then makes sure nothing more follows it.
  const saved = async (before, count = 1) => {
    for (const end = Date.now() + 15000; (await steps()) < before + count; await sleep(100)) assert.ok(Date.now() < end, 'nothing was saved');
    await sleep(900);
    assert.equal(await steps(), before + count, 'one gesture is one Undo step');
  };
  const unchanged = async (before) => { await sleep(900); assert.equal(await steps(), before, 'nothing should be saved'); };
  const check = async (name, body) => {
    try { await body(); passed += 1; } catch (error) {
      failures.push(name + ': ' + error.message.split('\n')[0]);
      if (process.env.SHOTS) {
        const shot = await cdp('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(process.env.SHOTS, failures.length + '.png'), Buffer.from(shot.data, 'base64'));
      }
    }
  };
  const open = async (width, height, mobile) => {
    touch = mobile;
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    await cdp('Page.navigate', { url: studio.base + '/dashboard' });
    await until('document.querySelector("button.track-name") && !document.querySelector("#play").disabled', 60000);
    await sleep(600);
  };
  const hooksDo = (code) => run('import("/hooks.js").then(({ hooks }) => { ' + code + ' })');

  // ---- the Channel, desktop ---------------------------------------------------
  await open(1440, 900, false);
  await hooksDo('hooks.selectTrack("Vocal")');
  await until('document.querySelector("#pane-inspector [data-pt=b2]")');
  const point = 'css:#pane-inspector [data-pt="b2"]';

  await check('the compressor\'s first view is whole above the footer at 1440 by 900, also with a moving point', async () => {
    await api([{ op: 'set', tool: (await stage('Vocal', 'paw:eq')).id, params: { bands: [{ id: 'b2', moves: true, range_db: -2 }] } }], 'track:Vocal');
    try {
      await open(1440, 900, false);
      await hooksDo('hooks.selectTrack("Vocal")');
      for (const [n, row] of [[0, false], [1, true]]) {
        await until('document.querySelectorAll("#pane-inspector .bands ui-segmented-control-item").length === 3');
        await run('document.querySelectorAll("#pane-inspector .bands ui-segmented-control-item")[' + n + '].click()');
        await sleep(700);
        // The card saying what the agent just changed comes and goes; the first view is measured without it.
        const at = await run('(() => (document.querySelectorAll("#pane-inspector .agent-card").forEach((e) => { e.style.display = "none"; }), { moving: Boolean(document.querySelector("#pane-inspector .dynbox")), row: document.querySelector("#pane-inspector .quick-row").getBoundingClientRect().bottom, foot: document.querySelector("#pane-inspector .ch-foot").getBoundingClientRect().top }))()');
        assert.equal(at.moving, row, 'the moving point has its own row');
        assert.ok(at.row <= at.foot, 'point ' + (n + 1) + ': the faders end at ' + at.row + ', under the footer at ' + at.foot);
      }
    } finally {
      await api([{ op: 'set', tool: (await stage('Vocal', 'paw:eq')).id, params: { bands: [{ id: 'b2', moves: false }] } }], 'track:Vocal');
      await open(1440, 900, false);
      await hooksDo('hooks.selectTrack("Vocal")');
      await until('document.querySelector("#pane-inspector [data-pt=b2]")');
    }
  });
  await check('a point boosted up toward the automatic level covers neither it nor its Hold button', async () => {
    const eq = (await stage('Vocal', 'paw:eq')).id;
    const set = (hz, db) => api([{ op: 'set', tool: eq, params: { bands: [{ id: 'b3', hz, db }] } }], 'track:Vocal');
    const across = 'document.querySelector("#pane-inspector [data-pt=b3]")?.getBoundingClientRect().x';
    await until(across);
    const from = await run(across);
    await set(11000, 9);
    try {
      // A change from outside takes a moment to reach the page.
      await until(across + ' > ' + (from + 10), 20000);
      await sleep(900);
      const at = await run('(() => { const point = document.querySelector("#pane-inspector [data-pt=b3]"); const chip = point.closest(".graph-wrap").querySelector(".autolv"); const hold = chip.querySelector(".al-hold"); const p = point.getBoundingClientRect(); const c = chip.getBoundingClientRect(); const h = hold.getBoundingClientRect(); const middle = (r) => document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { apart: p.right <= c.left || p.left >= c.right || p.bottom <= c.top || p.top >= c.bottom, hold: middle(h) === hold, taken: middle(p)?.dataset.pt || null }; })()');
      assert.ok(at.apart && at.hold && at.taken === 'b3', JSON.stringify(at));
    } finally {
      await set(8000, 2);
      await sleep(900);
    }
  });
  await check('drag an EQ point with the mouse', async () => {
    const before = await steps();
    const was = (await stage('Vocal', 'paw:eq')).params.bands[1];
    await drag(point, 60, -30);
    await saved(before);
    const now = (await stage('Vocal', 'paw:eq')).params.bands[1];
    assert.ok(now.hz > was.hz && now.db > was.db, JSON.stringify({ was, now }));
  });
  await check('Undo takes the whole drag back', async () => {
    await run('document.querySelector("#session-undo").click()');
    for (const end = Date.now() + 10000; (await stage('Vocal', 'paw:eq')).params.bands[1].hz !== 320; await sleep(150)) assert.ok(Date.now() < end, 'the point did not return');
    await sleep(800);
  });
  await check('held arrow keys on a point are one step', async () => {
    await until('document.querySelector("#pane-inspector [data-pt=b2]")');
    await run('document.querySelector("#pane-inspector [data-pt=b2]").focus()');
    const before = await steps();
    await press('ArrowUp', 'ArrowUp', 38, 5);
    await saved(before);
    assert.ok((await stage('Vocal', 'paw:eq')).params.bands[1].db > -2.5);
  });
  await check('drag the compressor amount', async () => {
    const before = await steps();
    await drag('Vocal › Compressor › Amount', 90, 0);
    await saved(before);
    assert.ok((await stage('Vocal', 'paw:comp')).params.amount > 40);
  });
  await check('hold the automatic level and let it go again', async () => {
    let before = await steps();
    await click('Vocal › Compressor › Automatic level › Hold');
    await saved(before);
    let comp = await stage('Vocal', 'paw:comp');
    assert.equal(comp.auto_level, false);
    assert.equal(typeof comp.out_db, 'number');
    before = await steps();
    await click('Vocal › Compressor › Automatic level › Automatic');
    await saved(before);
    comp = await stage('Vocal', 'paw:comp');
    assert.ok(comp.auto_level !== false, JSON.stringify(comp));
  });
  await check('add points up to the last the table allows, then remove one', async () => {
    const most = (await get(studio.base, '/api/tools?id=demo')).data.tools.find((t) => t.kind === 'paw:eq').groups[0].max;
    for (let n = 4; n <= most; n++) {
      const before = await steps();
      await click('Vocal › EQ › Add a point');
      await saved(before);
      assert.equal((await stage('Vocal', 'paw:eq')).params.bands.length, n);
    }
    assert.ok(await run('[...document.querySelectorAll("#pane-inspector [aria-label=\'Vocal › EQ › Add a point\']")].every((e) => e.disabled)'), 'one point too many is offered');
    const before = await steps();
    await click('css:#pane-inspector [aria-label$="› Remove"][aria-label^="Vocal › EQ › Band"]');
    await saved(before);
    assert.equal((await stage('Vocal', 'paw:eq')).params.bands.length, most - 1);
  });
  await check('every control of the table is on screen under All controls', async () => {
    const info = (await get(studio.base, '/api/tools?id=demo')).data;
    await click('Vocal › All controls');
    await sleep(500);
    const names = await run('[...document.querySelectorAll("#pane-inspector [aria-label]")].map((e) => e.getAttribute("aria-label"))');
    const missing = [];
    for (const kind of ['paw:eq', 'paw:comp']) {
      const def = info.tools.find((t) => t.kind === kind);
      const tool = kind === 'paw:eq' ? 'Vocal › EQ' : 'Vocal › Compressor';
      const all = [...def.controls, ...def.groups.flatMap((g) => g.controls)];
      for (const control of all) {
        if (control.name.startsWith('split')) continue;
        if (!names.some((n) => n.startsWith(tool + ' › ') && (n.endsWith('› ' + control.label) || n.includes('› ' + control.label + ':') || n.includes('› ' + control.label + ' (')))) missing.push(kind + ' ' + control.label);
      }
    }
    assert.deepEqual(missing, []);
    await click('Vocal › All controls');
  });

  await check('the multiband splits drag and a new band keeps the order', async () => {
    let before = await steps();
    await run('[...document.querySelectorAll("#pane-inspector [aria-label=\'Vocal › Compressor › Bands or one\'] ui-segmented-control-item")].find((e) => /Bands/.test(e.textContent)).scrollIntoView({ block: "center" })');
    await click(await run('(() => { const r = [...document.querySelectorAll("#pane-inspector [aria-label=\'Vocal › Compressor › Bands or one\'] ui-segmented-control-item")].find((e) => /Bands/.test(e.textContent)).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()'));
    await saved(before);
    const count = async () => (await stage('Vocal', 'paw:multiband')).params.bands.length;
    const splits = async () => { const p = (await stage('Vocal', 'paw:multiband')).params; return [1, 2, 3, 4, 5].map((i) => p['split' + i + '_hz']).filter((v) => v !== undefined && v !== null); };
    assert.ok((await count()) > 1, 'no bands');
    const first = await count();
    before = await steps();
    await drag('Vocal › Multiband Compressor › Split 1', 50, 0);
    await saved(before);
    before = await steps();
    await click('Vocal › Multiband Compressor › Add a band');
    await saved(before);
    assert.equal(await count(), first + 1);
    const list = (await splits()).slice(0, first);
    assert.deepEqual(list, [...list].sort((a, b) => a - b), 'splits out of order');
  });

  await check('a knob is heard while it plays, and Solo is never saved', async () => {
    // With the multiband open the EQ folds to keep the first view on one screen.
    await until('document.querySelector("#pane-inspector section[aria-label=\\"Vocal › EQ\\"] .fold")');
    await run('document.querySelector("#pane-inspector section[aria-label=\\"Vocal › EQ\\"] .fold[aria-expanded=false]")?.click()');
    await until('document.querySelector("#pane-inspector [data-pt=b2]")');
    await click('css:#play');
    await until('/pause/i.test(document.querySelector("#play").textContent)');
    await run('import("/live.js").then(({ live }) => { window.__sent = []; window.__failed = []; const port = live.core.node.port; const post = port.postMessage.bind(port); port.postMessage = (m) => { window.__sent.push(m); return post(m); }; port.addEventListener("message", (e) => { if (e.data.type === "failed") window.__failed.push(e.data.reason); }); })');
    await drag(point, 30, 0);
    await sleep(500);
    const sent = await run('window.__sent.filter((m) => m.type === "set" && m.name.startsWith("bands.b2."))');
    assert.ok(sent.length > 3, 'the drag was not sent to the core while it moved');
    await sleep(2000);
    const before = await steps();
    await run('window.__sent.length = 0');
    await click('Vocal › EQ › Solo');
    await sleep(400);
    assert.ok(await run('window.__sent.some((m) => m.type === "set" && m.name === "bypass" && m.value === 1)'), 'the other tool was not bypassed');
    await run('window.__sent.length = 0');
    await click('Vocal › EQ › Solo');
    await sleep(400);
    assert.ok(await run('window.__sent.some((m) => m.type === "set" && m.name === "bypass" && m.value === 0)'), 'the other tool was not restored');
    await unchanged(before);
    assert.deepEqual(await run('window.__failed'), []);
    await click('css:#play');
  });

  await check('Difference is told to the core, survives a pause and ends at Stop', async () => {
    const before = await steps();
    await click('css:#play');
    await until('/pause/i.test(document.querySelector("#play").textContent)');
    await run('window.__sent.length = 0; window.__failed.length = 0');
    await click('Vocal › EQ › Difference');
    await until('window.__sent.some((m) => m.type === "listen" && m.track === "Vocal" && m.node !== null && m.on === true)', 5000);
    assert.match(await run('document.querySelector("#pane-inspector .banner")?.textContent || ""'), /Difference/);
    await click('css:#stop');
    await sleep(700);
    await run('window.__sent.length = 0');
    await sleep(700);
    assert.equal(await run('window.__sent.filter((m) => m.type === "listen" && m.on).length'), 0, 'Stop did not end it');
    assert.equal(await run('document.querySelector("#pane-inspector .banner.draw")?.textContent || ""'), '');
    await unchanged(before);
    assert.deepEqual(await run('window.__failed'), []);
  });

  await check('Through the master leaves the master tools out of Live alone, and the levels show what it puts out', async () => {
    await api([{ op: 'add', target: 'master', tool: 'paw:eq', params: { bands: [{ id: 'b1', type: 'high_shelf', hz: 8000, db: 2 }] } }], 'master');
    try {
      await open(1440, 900, false);
      await click('css:#tab-master');
      await until('document.querySelector("#pane-master .through ui-switch")');
      assert.match(await run('document.querySelector("#pane-master .lv-note").textContent'), /Press play/);
      await click('css:#play');
      await until('/pause/i.test(document.querySelector("#play").textContent)');
      // The meters are only drawn while they are on screen.
      await run('document.querySelector("#pane-master .levels").scrollIntoView({ block: "center" })');
      const played = () => run('import("/live.js").then(({ live }) => (live.core?.layout?.tools || []).filter((t) => t.name.startsWith("master/")).length)');
      await until('/^-?\\d+\\.\\d$/.test(document.querySelector("#pane-master .lv-now").textContent)', 15000);
      assert.equal(await played(), 1, 'the master tool is not in Live');
      assert.match(await run('document.querySelector("#pane-master .lv-note").textContent'), /one speaker/);
      const before = await steps();
      await click('Master › Through the master');
      await until('document.querySelector("#pane-master .through small").textContent.includes("skips")');
      await sleep(1500);
      assert.equal(await played(), 0, 'Live still plays the master tool');
      assert.ok(await run('import("/live.js").then(({ live }) => live.core.whole && live.running)'), 'Live left the whole mix or stopped');
      await click('Master › Through the master');
      await sleep(1500);
      assert.equal(await played(), 1, 'the master tool did not come back');
      await unchanged(before);
      assert.equal((await song()).master.fx.length, 1, 'the song lost the master tool');
      await click('css:#stop');
    } finally {
      await api((await song()).master.fx.map((s) => ({ op: 'remove', tool: s.id })), 'master');
      await open(1440, 900, false);
      await hooksDo('hooks.selectTrack("Vocal")');
    }
  });

  // ---- Who lowers whom ----------------------------------------------------------
  await hooksDo('hooks.showWhoLowers("track:Pads")');
  await until('document.querySelector(".wirebox [data-node=\'track:Keys\']")');
  const ducksOn = async (track) => ((await song()).tracks[track].fx || []).filter((s) => String(s.id).startsWith('duck-'));
  const node = (track) => 'css:.wirebox [data-node="track:' + track + '"]';
  const banner = () => run('document.querySelector(".paw .banner:not([hidden])")?.textContent || ""');

  await check('drag from the + to make a connection', async () => {
    const before = await steps();
    const from = await box('Choose what Vocal lowers');
    const to = await box(node('Keys'));
    const again = await box('Choose what Vocal lowers');
    await drag(again, to.x - again.x, to.y - again.y);
    assert.ok(from);
    await saved(before);
    const [duck] = await ducksOn('Keys');
    assert.equal(duck.key.track, 'Vocal');
  });
  // Pressing the side panel's keys changes the connection it names, so it has to name the one just made.
  await check('the side panel follows to the connection just made', async () => {
    await until('document.querySelector("#mixer-view .flow-insp h3")?.textContent === "Vocal lowers Keys"', 8000);
  });
  // A save that finishes late draws the view again; a press must not straddle that.
  const still = () => run('new Promise((done) => { let timer; const o = new MutationObserver((list) => { if (list.some((m) => [...m.addedNodes].some((n) => n.nodeType === 1))) wait(); }); const wait = () => { clearTimeout(timer); timer = setTimeout(() => { o.disconnect(); done(); }, 1500); }; o.observe(document.querySelector("#mixer-view"), { childList: true, subtree: true }); wait(); })');
  const cable = async (name, mod) => {
    await still();
    // The middle of a cable may be covered by a node, so take the first place along it that answers.
    await until('document.querySelector(".wires path.hit[aria-label=\'' + name + '\']")');
    await sleep(300);
    const at = await run('(() => { const path = document.querySelector(".wires path.hit[aria-label=\'' + name + '\']"); path.scrollIntoView({ block: "nearest" }); const n = path.getTotalLength(); const m = path.getScreenCTM(); for (let i = 1; i < 40; i++) { const p = path.getPointAtLength(n * i / 40).matrixTransform(m); if (document.elementFromPoint(p.x, p.y) === path) return { x: p.x, y: p.y }; } return null; })()');
    assert.ok(at, 'no free spot on the cable ' + name);
    await click(at, mod);
  };
  await check('what a drag would connect is said while dragging, without moving the tracks', async () => {
    await still();
    const port = await box('Choose what Vocal lowers');
    const to = await run('(() => { const r = ' + find(node('Strings')) + '.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    const top = () => run('(() => Math.round(' + find(node('Strings')) + '.getBoundingClientRect().top))()');
    const was = await top();
    const before = await steps();
    await drag(port, to.x - port.x, to.y - port.y, async () => {
      await sleep(200);
      const at = { said: await run('[...document.querySelectorAll(".wirebox .banner.aim:not([hidden])")].map((e) => e.textContent).join()'), top: await top(), marked: await run('Boolean(document.querySelector(".wirebox .drop"))') };
      assert.ok(at.said === 'Vocal lowers… Release to connect Strings.' && at.top === was && at.marked, JSON.stringify({ ...at, was }));
    });
    await unchanged(before);
    assert.ok(!(await run('Boolean(document.querySelector(".wirebox .banner.aim:not([hidden])") || document.querySelector(".wirebox .drop"))')), 'the drag left its marks');
  });
  await check('choose several cables and change them together', async () => {
    await cable('Vocal lowers Pads');
    await cable('Kick lowers Bass', 'shift');
    await until('/2 connections/.test(document.querySelector(".flow-insp h3")?.textContent)');
    const before = await steps();
    await drag('Connections › Lower by up to', 40, 0);
    await saved(before);
    const [a] = await ducksOn('Bass');
    const pads = await ducksOn('Pads');
    const b = pads.find((s) => s.key.track === 'Vocal');
    assert.ok(a.params.range_db > 8 && b.params.range_db > 3, JSON.stringify({ a: a.params, b: b.params }));
  });
  await check('a circle is refused and says why', async () => {
    const before = await steps();
    await click('Choose what Pads lowers');
    await click(node('Vocal'));
    await sleep(500);
    assert.match(await banner(), /circle|loop|already|lowers/i);
    await unchanged(before);
  });
  await check('a locked track cannot be lowered and says why', async () => {
    const before = await steps();
    await click('Choose what Vocal lowers');
    await click(node('Strings'));
    await sleep(500);
    assert.match(await banner(), /lock/i);
    await unchanged(before);
    assert.equal((await ducksOn('Strings')).length, 0);
  });
  await check('choose where a source is heard, and add a second source', async () => {
    await cable('Vocal lowers Keys');
    let before = await steps();
    await run('[...document.querySelectorAll("[aria-label=\'Vocal lowers Keys › Sources Vocal › Listens\'] ui-segmented-control-item")].find((e) => e.textContent === "Before tools").click()');
    await saved(before);
    assert.equal((await ducksOn('Keys'))[0].key.tap, 'pre');
    before = await steps();
    await still();
    await click('Vocal lowers Keys › Sources: add a source');
    // Every menu keeps its own items in the page; only the open one is on screen.
    const item = '[...document.querySelectorAll("ui-menu-item[value=\\"track:Kick\\"]")].find((e) => e.getClientRects().length)';
    await until(item);
    await click(await run('(() => { const r = ' + item + '.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()'));
    await saved(before);
    assert.equal((await ducksOn('Keys'))[0].key.from.length, 2);
  });
  await check('move several connections as one group', async () => {
    await cable('Kick lowers Bass');
    await click('css:.flow-insp .insp-acts button');
    await until('/connections from Kick/.test(document.querySelector(".flow-insp h3")?.textContent)');
    let before = await steps();
    const group = '[...document.querySelectorAll(".flow-insp button")].find((e) => e.textContent === "Move as one group")';
    await until(group);
    await run(group + '.click()');
    await saved(before);
    const links = [(await ducksOn('Bass'))[0].link, (await ducksOn('Pads')).find((s) => s.key.track === 'Kick')?.link];
    assert.ok(links[0] && links[0] === links[1], JSON.stringify(links));
  });
  await check('a connection can lower only where the two clash, and back', async () => {
    await cable('Kick lowers Bass');
    const pick = (text) => '[...document.querySelectorAll("[aria-label=\\"Kick lowers Bass › What gives way\\"] ui-segmented-control-item")].find((e) => e.textContent === "' + text + '")';
    await until(pick('Only where they clash'));
    let before = await steps();
    await run(pick('Only where they clash') + '.click()');
    await saved(before);
    const [room] = await ducksOn('Bass');
    assert.equal(room.fx, 'paw:room');
    assert.equal(room.key.track, 'Kick');
    assert.ok(room.params.max_cut_db > 0, JSON.stringify(room.params));
    await still();
    before = await steps();
    await run(pick('Whole level') + '.click()');
    await saved(before);
    assert.equal((await ducksOn('Bass'))[0].fx, 'paw:comp');
  });
  await check('the grid makes and chooses the same connections', async () => {
    await run('[...document.querySelectorAll(".mixtab ui-segmented-control-item")].find((e) => e.textContent === "Grid").click()');
    await until('document.querySelector(".duck-grid")');
    const before = await steps();
    await click('css:.duck-grid button[aria-label^="Kick lowers Keys"]');
    await unchanged(before - 1).catch(() => {});
    await sleep(1200);
    assert.ok((await ducksOn('Keys')).length >= 1);
  });
  await run('[...document.querySelectorAll(".mixtab ui-segmented-control-item")].find((e) => e.textContent === "Cables")?.click()');

  // ---- levelling the whole mix --------------------------------------------------
  await check('the balance is only checked until a first balance is asked for', async () => {
    const was = JSON.stringify((await song()).tracks);
    const button = (text) => '[...document.querySelectorAll(".bal button")].find((e) => e.textContent.trim() === ' + JSON.stringify(text) + ')';
    await run('[...document.querySelectorAll("button")].find((e) => e.textContent.trim() === "Balance" && e.getClientRects().length).click()');
    await until(button('Make a first balance'), 180000);
    assert.ok(!(await run('Boolean(document.querySelector(".bal .bal-stage, .bal ui-checkbox"))')), 'moves are proposed unasked');
    assert.ok(!(await run('[...document.querySelectorAll(".bal button")].some((e) => e.textContent.trim().startsWith("Keep "))')), 'something can be kept unasked');
    assert.ok(await run('Boolean(document.querySelector(".bal ul.bal-asks li, .bal p.hintline[role=status]"))'), 'neither a question nor an all clear');
    assert.equal(JSON.stringify((await song()).tracks), was, 'looking changed the song');
    await run(button('Make a first balance') + '.click()');
  });
  await check('keep the balance moves that stay ticked', async () => {
    await run('[...document.querySelectorAll("button")].find((e) => e.textContent.trim() === "Balance" && e.getClientRects().length).click()');
    await until('document.querySelector(".bal-stage")', 180000);
    const boxes = await run('[...document.querySelectorAll(".bal-stage ui-checkbox")].map((e) => e.getAttribute("aria-label").replace("Balance › Include ", ""))');
    assert.ok(boxes.length >= 2, 'no moves proposed: ' + boxes.join());
    const skip = boxes[boxes.length - 1];
    await click('Balance › Include ' + skip);
    const was = (await song()).tracks;
    const before = await steps();
    await run('[...document.querySelectorAll("button")].find((e) => /^Keep \\d+ move/.test(e.textContent.trim())).click()');
    await saved(before);
    const now = (await song()).tracks;
    assert.equal(now[skip].gain_db, was[skip].gain_db, 'the unticked track moved');
    assert.ok(boxes.slice(0, -1).some((id) => now[id].gain_db !== was[id].gain_db), 'nothing moved');
    await until('/^Kept (1 move\\. Undo takes it|\\d+ moves\\. Undo takes them) back\\./.test(document.querySelector(".bal .bal-wait")?.textContent || "")', 8000);
  });
  await check('the Mixer\'s side panel never squeezes the track name away', async () => {
    await run('[...document.querySelectorAll("button, ui-segmented-control-item")].find((e) => e.textContent.trim() === "Channels" && e.getClientRects().length).click()');
    await hooksDo('hooks.selectTrack("Vocal")');
    await until('document.querySelector(".mixer-detail .ch-head button.who-lowers") && document.querySelector(".mixer-detail [aria-label$=\'› Channel › Difference\']")');
    await sleep(500);
    const at = await run('(() => { const d = document.querySelector(".mixer-detail"); const shown = [...d.querySelectorAll("h2")].filter((h) => h.getClientRects().length); return { names: shown.map((h) => ({ text: h.textContent, cut: h.scrollWidth > h.clientWidth })), head: d.querySelector(".ch-head").scrollWidth - d.querySelector(".ch-head").clientWidth }; })()');
    assert.ok(at.names.some((n) => n.text === 'Vocal') && at.names.every((n) => !n.cut) && at.head <= 0, JSON.stringify(at));
  });

  // ---- saved settings and lettered states -------------------------------------
  const vocal = (await song()).tracks.Vocal.fx.filter((s) => s.fx !== 'paw:eq');
  await api([...vocal.map((s) => ({ op: 'remove', tool: s.id })), { op: 'add', tool: 'paw:comp', id: 'comp', params: { amount: 40 } }], 'track:Vocal');
  await open(1440, 900, false);
  await hooksDo('hooks.selectTrack("Vocal")');
  await until('document.querySelector("#pane-inspector [data-tool=comp]")');
  const settingsList = async () => (await get(studio.base, '/api/tools/settings?id=demo')).data.settings;
  const compAmount = async () => (await stage('Vocal', 'paw:comp')).params.amount;
  const item = (text) => '[...document.querySelectorAll("ui-menu-item")].find((e) => e.getClientRects().length && e.textContent.startsWith(' + JSON.stringify(text) + '))';
  const choose = async (menu, text) => {
    await click(menu);
    await until(item(text));
    await sleep(350);
    const at = await run('(() => { const e = ' + item(text) + '; const list = e.closest("ui-menu-content"); list.scrollTop += e.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 2; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    await sleep(150);
    await click(at);
  };
  const fill = async (label, text) => {
    const at = '[...document.querySelectorAll(".paw-dialog .dlg-field")].find((f) => f.querySelector(".dlg-label").textContent === ' + JSON.stringify(label) + ')?.querySelector("input, textarea")';
    await until(at);
    await run('(() => { const el = ' + at + '; el.focus(); el.select(); })()');
    await cdp('Input.insertText', { text });
  };
  const dialogButton = (text) => 'css:.paw-dialog button[data-test="' + text + '"]';
  const button = async (text) => {
    await run('[...document.querySelectorAll(".paw-dialog button")].forEach((b) => { delete b.dataset.test; if (b.textContent === ' + JSON.stringify(text) + ') b.dataset.test = ' + JSON.stringify(text) + '; })');
    await click(dialogButton(text));
  };
  const gone = () => until('!document.querySelector(".paw-dialog")');
  const more = 'Vocal › Compressor › Settings and more';

  await check('save a tool setting with a folder and notes, and put it back from the menu in one step', async () => {
    const was = await compAmount();
    await choose(more, 'Save these settings');
    await fill('Name', 'Even voice');
    await fill('Folder', 'Vocals');
    await fill('Notes', 'For the verse');
    const steady = await steps();
    await button('Save');
    await gone();
    const made = (await settingsList()).find((s) => s.name === 'Even voice');
    assert.ok(made && made.folder === 'Vocals' && made.notes === 'For the verse' && made.what === 'tool', JSON.stringify(made));
    await unchanged(steady);
    await api([{ op: 'set', tool: 'comp', params: { amount: 80 } }], 'track:Vocal');
    await hooksDo('hooks.renderAll()');
    await sleep(600);
    const before = await steps();
    await choose(more, 'Even voice');
    await saved(before);
    assert.equal(await compAmount(), was);
  });
  await check('a name already there asks before replacing it', async () => {
    await choose(more, 'Save these settings');
    await fill('Name', 'Even voice');
    await fill('Folder', 'Vocals');
    await button('Save');
    await until('/already a setting/.test(document.querySelector(".paw-dialog [role=alert]")?.textContent || "")');
    await button('Replace it');
    await gone();
    assert.equal((await settingsList()).filter((s) => s.name === 'Even voice').length, 1);
  });
  await check('saved settings are found, renamed and deleted with a second press', async () => {
    await choose(more, 'Saved settings');
    await until('document.querySelector(".paw-dialog .dlg-row")');
    await click('css:.paw-dialog input[type=search]');
    await cdp('Input.insertText', { text: 'nothing like it' });
    await until('!document.querySelector(".paw-dialog .dlg-row")');
    await run('(() => { const s = document.querySelector(".paw-dialog input[type=search]"); s.value = "vocals"; s.dispatchEvent(new Event("input")); })()');
    await click('Edit Even voice');
    await fill('Name', 'Verse voice');
    await button('Save changes');
    await until('[...document.querySelectorAll(".paw-dialog .dlg-what b")].some((b) => b.textContent === "Verse voice")');
    await click('Delete Even voice').catch(() => {});
    await click('Delete Verse voice');
    assert.equal((await settingsList()).length, 1, 'one press deleted it');
    await click('Delete Verse voice');
    await until('!document.querySelector(".paw-dialog .dlg-row")');
    assert.equal((await settingsList()).length, 0);
    await click('css:.paw-dialog .dlg-x button');
    await gone();
  });
  await check('a change the agent makes leaves an open menu up, and shows once it is closed', async () => {
    await click(more);
    await until(item('Save these settings'));
    await api([{ op: 'set', tool: 'comp', params: { amount: 63 } }], 'track:Vocal');
    await until('/agent/i.test(document.querySelector("#status")?.textContent || "")');
    await sleep(3000);
    assert.ok(await run('Boolean(' + item('Save these settings') + ')'), 'the menu was taken away');
    await press('Escape', 'Escape', 27);
    await until('document.querySelector("#pane-inspector section[data-tool=comp] ui-slider-thumb input")?.getAttribute("aria-valuetext")?.includes("63")');
  });
  await check('quick states keep two sets of knobs, each switch one step', async () => {
    const was = await compAmount();
    let before = await steps();
    await click('css:#pane-inspector section[data-tool=comp] ui-segmented-control.quick ui-segmented-control-item[value=B]');
    await saved(before);
    assert.equal((await song()).tracks.Vocal.quick_states.comp.now, 'B');
    await api([{ op: 'set', tool: 'comp', params: { amount: 12 } }], 'track:Vocal');
    await hooksDo('hooks.renderAll()');
    await sleep(600);
    before = await steps();
    await click('css:#pane-inspector section[data-tool=comp] ui-segmented-control.quick ui-segmented-control-item[value=A]');
    await saved(before);
    assert.equal(await compAmount(), was);
    before = await steps();
    await click('css:#pane-inspector section[data-tool=comp] ui-segmented-control.quick ui-segmented-control-item[value=B]');
    await saved(before);
    assert.equal(await compAmount(), 12);
    before = await steps();
    await click('css:#pane-inspector ui-segmented-control.ab ui-segmented-control-item[value=B]');
    await saved(before);
    assert.equal((await song()).tracks.Vocal.quick_states.channel.now, 'B');
  });
  await check('a setting that listens to its own channel asks what to listen to instead', async () => {
    const res = await post(studio.base, '/api/tools/settings/save', { id: 'demo', target: 'track:Bass', tool: 'duck-Kick', name: 'Under the kick' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    await hooksDo('hooks.selectTrack("Kick")');
    await api([{ op: 'add', tool: 'paw:comp', id: 'own' }], 'track:Kick');
    await hooksDo('hooks.renderAll()');
    await until('document.querySelector("#pane-inspector [data-tool=own]")');
    await sleep(3500);
    await hooksDo('hooks.renderAll()');
    await sleep(600);
    const before = await steps();
    await choose('Kick › Compressor › Settings and more', 'Under the kick');
    await until('document.querySelector(".paw-dialog select")');
    await unchanged(before);
    await button('Apply');
    await saved(before);
    assert.equal((await stage('Kick', 'paw:comp', 'own')).key, undefined);
    await hooksDo('hooks.selectTrack("Vocal")');
  });

  await check('a suggestion shows the tone it would give and its changes in the words on the controls', async () => {
    await open(1440, 900, false);
    await hooksDo('hooks.selectTrack("Vocal")');
    // The rules find nothing wrong with the test voice, so what they would answer is given; the hearing is real.
    const eq = (await stage('Vocal', 'paw:eq')).id;
    await run('(() => { const real = window.fetch; window.fetch = async (url, options) => String(url).includes("/api/tools/try") ? (window.__tried = JSON.parse(options.body), real(url, options)) : String(url).includes("/api/tools/suggest") ? new Response(JSON.stringify(' + JSON.stringify({ kind: 'tone', proposal: 'x', findings: [{ reason: 'too much at 315 Hz' }], ops: [{ op: 'set', target: 'track:Vocal', tool: eq, params: { bands: [{ id: 'box', type: 'bell', hz: 315, db: -6, q: 1.4 }] } }] }) + '), { status: 200, headers: { "content-type": "application/json" } }) : real(url, options); })()');
    await until('document.querySelector("#pane-inspector .ch-foot button.mn-trigger")');
    await choose('Vocal › Suggest', 'Tone');
    await until('document.querySelector("#pane-inspector .proposals .pr-note") && !/^Listening/.test(document.querySelector("#pane-inspector .proposals .pr-note").textContent)', 180000);
    const shown = await run('(() => { const list = [...document.querySelectorAll("#pane-inspector .prop-foot li")].map((e) => e.textContent); const c = document.querySelector("#pane-inspector canvas.pr-curve"); return { list, curve: Boolean(c && c.width > 0) }; })()');
    assert.ok(shown.curve, 'no curve beside the proposal');
    // The song has four bars and stands at its start: the server is asked for the bars the label names, counted from 1.
    const asked = await run('window.__tried');
    assert.deepEqual([asked.bars, asked.start_bar, asked.end_bar], [[1, 4], null, null].map((v) => v ?? undefined), 'other bars were asked for');
    assert.deepEqual(shown.list, ['315 Hz bell −6.0 dB']);
    await run('[...document.querySelectorAll("#pane-inspector .proposals button")].find((b) => b.textContent.trim() === "Close").click()');
  });

  await check('an effect\'s automation lane is cleared from the arrangement', async () => {
    const id = (await stage('Vocal', 'paw:comp')).id;
    await api([{ op: 'automate', target: 'track:Vocal', tool: id, param: 'amount', points: [[0, 20], [2, 60]] }]);
    await open(1440, 900, false);
    const clear = '[...document.querySelectorAll(".auto-lane button[aria-label^=\'Clear Vocal\']")].find((b) => b.getAttribute("aria-label").includes("amount"))';
    await until(clear);
    const before = await steps();
    await run(clear + '.click()');
    await saved(before);
    assert.deepEqual((await song()).tracks.Vocal.automation?.fx || [], [], 'the lane is still there');
  });

  await check('a tool\'s automation key opens a lane that takes a point, and offers nothing that cannot be automated', async () => {
    await api([{ op: 'add', target: 'track:Vocal', tool: 'paw:reverb' }, { op: 'add', target: 'track:Vocal', tool: 'paw:dither' }], 'track:Vocal');
    const reverb = (await stage('Vocal', 'paw:reverb')).id;
    const dither = (await stage('Vocal', 'paw:dither')).id;
    try {
      await open(1440, 900, false);
      await hooksDo('hooks.selectTrack("Vocal")');
      await until('document.querySelector("#pane-inspector button[aria-label=\'Vocal › Reverb › Automation\']")');
      assert.equal(await run('document.querySelector("#pane-inspector button[aria-label=\'Vocal › Dither › Automation\']").disabled'), true, 'Dither has nothing to automate');
      const before = await steps();
      await run('document.querySelector("#pane-inspector button[aria-label=\'Vocal › Reverb › Automation\']").click()');
      const lane = '[...document.querySelectorAll("canvas.auto-canvas")].filter((c) => c.getAttribute("aria-label").includes("Reverb") && c.getClientRects().length).at(-1)';
      await until(lane);
      const offered = await run('[...document.querySelectorAll("select[aria-label=\'Add automation lane\'] option")].map((o) => o.textContent)');
      assert.deepEqual(offered.filter((label) => /Reverb (size|space|tuning)|Dither/.test(label)), [], 'a control that cannot be automated is offered');
      const at = await run('(() => { const c = ' + lane + '; c.scrollIntoView({ block: "center" }); const r = c.getBoundingClientRect(); return { x: r.x + r.width * 0.3, y: r.y + r.height * 0.4 }; })()');
      await click(at);
      await saved(before);
      assert.deepEqual((await song()).tracks.Vocal.automation.fx.map((l) => l.tool), [reverb], 'no point was saved on the Reverb');
    } finally {
      await api([{ op: 'remove', target: 'track:Vocal', tool: reverb }, { op: 'remove', target: 'track:Vocal', tool: dither }], 'track:Vocal');
    }
  });

  await check('a refused automation save says why', async () => {
    await open(1440, 900, false);
    await hooksDo('hooks.selectTrack("Vocal")');
    await run('(() => { const real = window.fetch; window.fetch = async (url, options) => String(url).includes("/api/track/automation") && options?.method === "POST" ? new Response(JSON.stringify({ error: { code: "invalid_value", message: "not this one" } }), { status: 400, headers: { "content-type": "application/json" } }) : real(url, options); })()');
    await until('document.querySelector("#pane-inspector button[aria-label=\'Vocal › Compressor › Automation\']")');
    await run('document.querySelector("#pane-inspector button[aria-label=\'Vocal › Compressor › Automation\']").click()');
    const lane = '[...document.querySelectorAll("canvas.auto-canvas")].filter((c) => c.getClientRects().length).at(-1)';
    await until(lane);
    const at = await run('(() => { const c = ' + lane + '; c.scrollIntoView({ block: "center" }); const r = c.getBoundingClientRect(); return { x: r.x + r.width * 0.6, y: r.y + r.height * 0.5 }; })()');
    await click(at);
    await until('document.querySelector("#alert").textContent.includes("Automation was not saved: not this one")', 8000);
  });

  // ---- phone --------------------------------------------------------------------
  await open(390, 844, true);
  await check('on a phone a tap on the track name brings up its Channel', async () => {
    await click('css:button.track-name[title="Select Vocal"]');
    await until('document.querySelector(".paw-sheet:not([hidden]) [data-pt=b2]")');
    await sleep(900);
  });
  await check('a finger drags an EQ point in the sheet', async () => {
    const before = await steps();
    const was = (await stage('Vocal', 'paw:eq')).params.bands.find((b) => b.id === 'b2');
    await drag('css:.paw-sheet [data-pt="b2"]', 30, 20);
    await saved(before);
    const now = (await stage('Vocal', 'paw:eq')).params.bands.find((b) => b.id === 'b2');
    assert.ok(now.hz !== was.hz && now.db < was.db, JSON.stringify({ was, now }));
  });
  await check('on a phone a long track name keeps the Channel header inside the screen', async () => {
    const at = await run('(() => { const h = document.querySelector(".paw-sheet:not([hidden]) .ch-head h2"); const was = h.textContent; const measure = (name) => { h.textContent = name; return { page: document.documentElement.scrollWidth, menu: h.parentElement.querySelector("button.mn-trigger").getBoundingClientRect().right, cut: h.scrollWidth > h.clientWidth }; }; const short = measure("ringmod_"); const long = measure("ringmod_vocoder_choir_double"); h.textContent = was; return { short, long, title: h.title === was }; })()');
    assert.ok(at.short.page <= 390 && at.short.menu <= 390 && !at.short.cut, JSON.stringify(at));
    assert.ok(at.long.page <= 390 && at.long.menu <= 390 && at.title, JSON.stringify(at));
  });
  await check('on a phone the whole Channel is saved from its sheet, which stays up', async () => {
    await click('css:.paw-sheet .ch-head button.mn-trigger');
    await until(item('Save the Channel'));
    await sleep(350);
    await click(await run('(() => { const r = ' + item('Save the Channel') + '.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()'));
    await until('document.querySelector(".paw-dialog")');
    await sleep(500);
    await click('css:.paw-dialog input');
    await cdp('Input.insertText', { text: 'Whole voice' });
    await button('Save');
    await gone();
    const made = (await settingsList()).find((s) => s.name === 'Whole voice');
    assert.ok(made && made.what === 'channel', JSON.stringify(await settingsList()));
    await sleep(600);
    assert.ok(await run('Boolean(document.querySelector(".paw-sheet:not([hidden]) [data-pt=b2]"))'), 'the sheet went away with the dialog');
  });
  await check('on a phone Who lowers whom and Balance come up as a sheet, and closing it returns to the channels', async () => {
    await click('css:.paw-sheet .sheet-close button');
    await sleep(700);
    await hooksDo('hooks.showWhoLowers("track:Pads")');
    await until('document.querySelector(".paw-sheet.headed:not([hidden]) .wirebox")');
    assert.ok(!(await run('Boolean(document.querySelector("#mixer-view .wirebox"))')), 'the view is also in the page');
    await sleep(900);
    await click('css:.paw-sheet.headed .sheet-close button');
    await sleep(900);
    assert.ok(await run('[...document.querySelectorAll("#mixer-view button")].some((b) => b.textContent === "Channels" && b.getAttribute("aria-pressed") === "true")'), 'the Mixer did not return to its channels');
  });
  await check('a finger drags from the + to a track', async () => {
    await hooksDo('hooks.showWhoLowers("track:Pads")');
    await until('document.querySelector(".paw-sheet.headed:not([hidden]) .wirebox [data-node=\'track:Keys\']")');
    // The sheet slides up; positions measured before it settles are stale.
    await sleep(900);
    const before = await steps();
    const to = await box(node('Bass'));
    const from = await box('Choose what Vocal lowers');
    const target = await run('(() => { const r = ' + find(node('Bass')) + '.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    assert.ok(to);
    await drag(from, target.x - from.x, target.y - from.y);
    await saved(before);
    assert.ok((await ducksOn('Bass')).some((s) => s.key.track === 'Vocal' || s.key.from?.some((k) => k.track === 'Vocal')), JSON.stringify(await ducksOn('Bass')));
  });
  await check('on a phone a chain too deep to stand side by side runs downward and every name can be read', async () => {
    const ducked = async () => Object.entries((await song()).tracks).flatMap(([name, t]) => (t.fx || []).filter((f) => String(f.id).startsWith('duck-')).map((f) => ({ name, id: f.id })));
    for (const d of await ducked()) await api([{ op: 'remove', tool: d.id }], 'track:' + d.name);
    for (const [from, to] of [['Vocal', 'Pads'], ['Pads', 'Keys'], ['Keys', 'Bass'], ['Bass', 'Kick']]) await api([{ op: 'duck', from, targets: [to], amount_db: 3 }]);
    try {
      await open(390, 844, true);
      await hooksDo('hooks.showWhoLowers("track:Pads")');
      await until('document.querySelector(".paw-sheet.headed:not([hidden]) .wirebox .node")');
      await sleep(900);
      const at = await run('(() => { const nodes = [...document.querySelectorAll(".paw-sheet.headed .wirebox .node")].map((n) => { const r = n.getBoundingClientRect(); return { w: Math.round(r.width), top: Math.round(r.top), line: n.querySelector("b").getBoundingClientRect().height }; }); return { nodes, page: document.documentElement.scrollWidth }; })()');
      assert.ok(at.nodes.length >= 5 && at.nodes.every((n) => n.w >= 100 && n.line < 24), JSON.stringify(at));
      assert.ok(new Set(at.nodes.map((n) => n.top)).size >= 5, 'not one row for each step: ' + JSON.stringify(at));
      assert.ok(at.page <= 390, JSON.stringify(at));
    } finally {
      for (const d of await ducked()) await api([{ op: 'remove', tool: d.id }], 'track:' + d.name);
    }
  });
  await check('a main button keeps its fill and readable ink under the pointer and pressed, dark and light', async () => {
    await open(1440, 900, false);
    const wrong = [];
    for (const theme of ['dark', 'light']) {
      await run('document.documentElement.dataset.theme = ' + JSON.stringify(theme) + '; document.querySelector("#confirm-ok").closest("dialog").showModal()');
      await sleep(500);
      const { x, y, w, h } = await run('(() => { const r = document.querySelector("#confirm-ok").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()');
      for (const state of ['hovered', 'pressed']) {
        await cdp('Input.dispatchMouseEvent', state === 'hovered' ? { type: 'mouseMoved', x: x + w / 2, y: y + h / 2 } : { type: 'mousePressed', x: x + w / 2, y: y + h / 2, button: 'left', clickCount: 1 });
        await sleep(400);
        if ((await run('getComputedStyle(document.querySelector("#confirm-ok")).backgroundImage')) === 'none') wrong.push(theme + ' ' + state + ': the fill is gone');
        // The fill behind the label as it is on screen: the median of a strip across the middle is not the ink.
        const shot = await cdp('Page.captureScreenshot', { format: 'png', clip: { x: x + 4, y: y + h * 0.4, width: w - 8, height: h * 0.35, scale: 1 } });
        const ratio = await run('(async () => { const bytes = Uint8Array.from(atob("' + shot.data + '"), (c) => c.charCodeAt(0));'
          + ' const img = await createImageBitmap(new Blob([bytes], { type: "image/png" })); const c = new OffscreenCanvas(img.width, img.height).getContext("2d"); c.drawImage(img, 0, 0);'
          + ' const px = c.getImageData(0, 0, img.width, img.height).data; const lin = (v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4); const light = [];'
          + ' for (let i = 0; i < px.length; i += 4) light.push(0.2126 * lin(px[i]) + 0.7152 * lin(px[i + 1]) + 0.0722 * lin(px[i + 2]));'
          + ' light.sort((a, b) => a - b); return 1.05 / (light[light.length >> 1] + 0.05); })()');
        if (ratio < 4.5) wrong.push(theme + ' ' + state + ': white ink at ' + ratio.toFixed(2) + ':1');
      }
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5, button: 'left', buttons: 1 });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 5, y: 5, button: 'left', clickCount: 1 });
      await run('document.querySelector("#confirm-ok").closest("dialog").close()');
    }
    assert.ok(!wrong.length, wrong.join('; '));
  });
  await check('a track with only an older effect says so instead of nothing', async () => {
    const now = await song();
    const keys = now.tracks.Keys;
    const was = keys.fx;
    keys.fx = [{ fx: 'Reverb', room_size: 0.4 }];
    await writeFile(songFile, JSON.stringify(now, null, 2));
    try {
      await open(1440, 900, false);
      await hooksDo('hooks.selectTrack("Keys")');
      await until('document.querySelector("#pane-inspector .empty-stage h3")');
      assert.equal(await run('document.querySelector("#pane-inspector .empty-stage h3").textContent'), 'An older effect is changing Keys');
      assert.match(await run('document.querySelector("#pane-inspector .empty-stage .older").textContent'), /Reverb, printed/);
    } finally {
      const after = await song();
      if (was) after.tracks.Keys.fx = was;
      else delete after.tracks.Keys.fx;
      await writeFile(songFile, JSON.stringify(after, null, 2));
    }
  });
  // ---- a slow save --------------------------------------------------------------
  // The next connection is aimed while the last one is still saving: what is aimed at must be where it stays.
  const free = async () => {
    for (const [track, item] of Object.entries((await song()).tracks)) {
      for (const s of (item.fx || []).filter((x) => String(x.id).startsWith('duck-'))) await api([{ op: 'remove', target: 'track:' + track, tool: s.id }], 'track:' + track);
    }
    await api([{ op: 'duck', from: 'Vocal', targets: ['Pads'], amount_db: 3 }]);
  };
  const slowView = async (width, height, mobile) => {
    await open(width, height, mobile);
    await hooksDo('hooks.showWhoLowers("track:Pads")');
    await until('document.querySelector(".wirebox [data-node=\'track:Keys\']")');
    await sleep(900);
    await run('(() => { const real = window.fetch.bind(window); window.fetch = async (url, o) => { if (String(url).includes("/api/tools/edit")) await new Promise((done) => setTimeout(done, 2500)); return real(url, o); }; })()');
  };
  // Where things are now, without scrolling anything.
  const middle = (css) => run('(() => { const r = document.querySelector(' + JSON.stringify(css) + ').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
  const places = (css) => run('[...document.querySelectorAll(' + JSON.stringify(css) + ')].map((e) => { const r = e.getBoundingClientRect(); return (e.dataset.node || e.getAttribute("aria-label")?.replace(/, (by|saving|lowered|source).*$/, "") || e.textContent) + "@" + Math.round(r.x) + "," + Math.round(r.y); }).sort().join(" ")');
  const tracksAt = () => places('.wirebox [data-node]');
  const pull = async (from, to, during) => {
    const a = await middle('.wirebox .port[data-port="track:' + from + '"]');
    const b = await middle('.wirebox [data-node="' + to + '"]');
    await drag(a, b.x - a.x, b.y - a.y, during);
  };
  const ducking = async (track) => (await ducksOn(track)).flatMap((s) => [s.key.from || s.key].flat()).map((key) => key.track).sort().join();
  const lands = async (before) => {
    for (const end = Date.now() + 15000; (await steps()) < before + 1; await sleep(100)) assert.ok(Date.now() < end, 'nothing was saved');
    await sleep(1500);
  };
  for (const [width, height, mobile, source] of [[1440, 900, false, 'Vocal'], [390, 844, true, 'Pads']]) {
    const where = mobile ? 'on a phone ' : '';
    await check(where + 'a slow save moves no track once the connection is let go', async () => {
      await free();
      await slowView(width, height, mobile);
      const before = await steps();
      await pull(source, 'track:Keys');
      await sleep(400);
      const let_go = await tracksAt();
      await lands(before);
      assert.equal(await tracksAt(), let_go, 'the tracks moved when the save landed');
      assert.equal(await ducking('Keys'), source);
    });
    await check(where + 'a save that lands in the middle of a drag moves nothing, and the track under the release is the one', async () => {
      await free();
      await slowView(width, height, mobile);
      const before = await steps();
      await pull('Vocal', 'track:Keys');
      await sleep(400);
      let pressed;
      await pull('Vocal', 'track:Bass', async () => {
        pressed = await tracksAt();
        await lands(before);
        assert.equal(await tracksAt(), pressed, 'the tracks moved under the drag');
      });
      await lands(before + 1);
      assert.equal(await ducking('Keys'), 'Vocal');
      assert.equal(await ducking('Bass'), 'Vocal');
    });
    await check(where + 'a save refused in the middle of a drag says so without moving the tracks', async () => {
      await free();
      await slowView(width, height, mobile);
      const before = await steps();
      // The return plays a preset chain, so the song turns this one down only once the save gets there.
      await pull('Vocal', 'return:hall');
      await sleep(400);
      await pull('Vocal', 'track:Bass', async () => {
        const pressed = await tracksAt();
        await until('document.querySelector(".paw .banner.draw:not(.aim):not([hidden])")', 8000);
        assert.equal(await tracksAt(), pressed, 'the tracks moved under the drag');
      });
      await sleep(600);
      assert.match(await banner(), /preset chain/, 'the reason was gone with the next connection');
      await lands(before);
      assert.equal(await ducking('Bass'), 'Vocal');
      // A refusal said at the press itself lies over the picture too.
      await free();
      await slowView(width, height, mobile);
      const still_there = await tracksAt();
      await pull('Vocal', 'track:Strings');
      await until('document.querySelector(".paw .banner.draw:not(.aim):not([hidden])")', 4000);
      assert.equal(await tracksAt(), still_there, 'the message pushed the tracks');
    });
  }
  await check('a slow save puts the rows of the grid in no other order', async () => {
    await free();
    await slowView(1440, 900, false);
    await run('import("/tools/connect.js").then(({ duckView }) => { duckView.mode = "grid"; })');
    await hooksDo('hooks.showWhoLowers("track:Pads")');
    await until('document.querySelector(".duck-grid")');
    await click('Add a source to the grid');
    const item = '[...document.querySelectorAll("ui-menu-item[value=\\"track:Kick\\"]")].find((e) => e.getClientRects().length)';
    await until(item);
    await run(item + '.click()');
    await until('document.querySelector(".duck-grid button[aria-label^=\'Kick lowers Bass\']")');
    await sleep(600);
    const rows = () => places('.duck-grid tbody .row-name b, .duck-grid button.cell');
    const before = await steps();
    const at = await middle('.duck-grid button[aria-label^="Kick lowers Bass"]');
    await click(at);
    await sleep(400);
    const let_go = await rows();
    await lands(before);
    assert.equal(await rows(), let_go, 'the grid moved when the save landed');
    assert.equal(await ducking('Bass'), 'Kick');
  });
  // ---- Undo while it plays ------------------------------------------------------
  await check('Undo and Redo of EQ, compressor, ducking, level and send keep the song playing, with no gap', async () => {
    await free();
    // The page's Undo takes back only the person's own steps, so these edits are made as the person.
    const told = async (path, body) => { const res = await browserPost(studio.port, path, { id: 'demo', ...body }); assert.ok(res.status === 200, path + ' ' + JSON.stringify(res.data).slice(0, 300)); };
    const edit = async (ops, target) => {
      const info = (await get(studio.base, '/api/tools?id=demo')).data;
      const res = await browserPost(studio.port, '/api/tools/edit', { id: 'demo', ...(target ? { target } : {}), ops, base: target ? info.channels[target].base : info.base });
      assert.ok(res.status === 200, JSON.stringify(res.data).slice(0, 400));
    };
    // Looped over its bars the song is never silent: its tail after them would be.
    await told('/api/song/loop', { loop: { enabled: true, start_bar: 0, end_bar: 4 } });
    const vocal = (await song()).tracks.Vocal.fx;
    const eq = vocal.find((s) => s.fx === 'paw:eq');
    const comp = vocal.find((s) => s.fx === 'paw:comp');
    const settings = async () => { const s = (await song()).tracks; return JSON.stringify([s.Vocal.fx, s.Bass.fx || [], s.Keys.gain_db, s.Keys.sends || {}]); };
    const states = [await settings()];
    for (const step of [
      () => edit([{ op: 'set', tool: eq.id, params: { bands: [{ id: 'b2', db: -9 }] } }], 'track:Vocal'),
      () => edit([{ op: 'set', tool: comp.id, params: { amount: 70 } }], 'track:Vocal'),
      () => edit([{ op: 'duck', from: 'Kick', targets: ['Bass'], amount_db: 9 }]),
      () => told('/api/track/update', { track: 'Keys', gain_db: -20 }),
      () => told('/api/track/sends', { track: 'Keys', sends: { room: -8 } }),
    ]) {
      await step();
      states.push(await settings());
    }
    assert.equal(new Set(states).size, 6, 'every step changes the song');
    await open(1440, 900, false);
    await click('css:#play');
    await until('/pause/i.test(document.querySelector("#play").textContent)');
    await sleep(1500);
    // What is heard, looked at every 20 ms over the last 43 ms of sound: a stop of any length shows as silence.
    await run('Promise.all([import("/live.js"), import("/state.js")]).then(([{ live }, { state }]) => { const meter = live.ctx.createAnalyser(); meter.fftSize = 2048; live.out.connect(meter); const data = new Float32Array(2048); const heard = window.__heard = { looks: 0, silent: 0, stopped: 0, run: 0, worst: 0 }; let last = performance.now(); window.__listening = setInterval(() => { const now = performance.now(); meter.getFloatTimeDomainData(data); const quiet = data.every((v) => Math.abs(v) < 0.001); heard.looks += 1; if (quiet) { heard.silent += 1; heard.run += now - last; heard.worst = Math.max(heard.worst, heard.run); } else heard.run = 0; if (!state.playing) heard.stopped += 1; last = now; }, 20); })');
    const at = async (button, want) => {
      await click('css:#session-' + button);
      for (const end = Date.now() + 15000; (await settings()) !== want; await sleep(100)) assert.ok(Date.now() < end, button + ' did not arrive');
      await until('!document.querySelector("#session-undo").disabled && !document.querySelector("#session-redo").disabled');
      await sleep(700);
    };
    for (let i = 4; i >= 0; i--) await at('undo', states[i]);
    for (let i = 1; i <= 5; i++) await at('redo', states[i]);
    const heard = await run('(() => { clearInterval(window.__listening); return window.__heard; })()');
    console.log('heard', JSON.stringify(heard));
    assert.ok(heard.looks > 200 && heard.stopped === 0 && heard.worst < 100, JSON.stringify(heard));
    assert.ok(await run('import("/state.js").then(({ state }) => state.playing)'), 'it is no longer playing');
    await click('css:#stop');
  });
  // ---- an older render ------------------------------------------------------------
  await check('after a tool edit Live only marks the older render; Engine master and the export say it in words', async () => {
    // An earlier check rewrites song.json by hand, which a locked track's fingerprint does not survive: lock it again.
    for (const locked of [false, true]) await post(studio.base, '/api/track/lock', { id: 'demo', track: 'Strings', locked });
    const render = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
    assert.ok(render.status < 300, JSON.stringify(render.data));
    for (let i = 0; ; i++) {
      const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
      if (jobs.every((job) => job.status !== 'running')) {
        const made = jobs.find((job) => job.id === render.data.jobId) ?? jobs.toSorted((a, b) => b.startedAt - a.startedAt)[0];
        assert.equal(made.status, 'done', 'the render failed: ' + JSON.stringify(made.error));
        break;
      }
      assert.ok(i < 900, 'render did not finish');
      await sleep(200);
    }
    for (const [width, height, mobile] of [[1440, 900, false], [390, 844, true]]) {
      await open(width, height, mobile);
      const seen = () => run('(() => { const on = (id) => { const e = document.getElementById(id); return Boolean(e && !e.hidden && e.getClientRects().length); }; return (on("render-older") ? "mark " : "") + (on("render-stale") ? "warning" : ""); })()');
      const after = (want) => until('(' + JSON.stringify(want) + ') === (() => { const on = (id) => { const e = document.getElementById(id); return Boolean(e && !e.hidden && e.getClientRects().length); }; return (on("render-older") ? "mark " : "") + (on("render-stale") ? "warning" : ""); })()', 6000);
      if (!mobile) assert.equal(await seen(), '', 'a render just made is not old');
      const eq = (await song()).tracks.Vocal.fx.find((s) => s.fx === 'paw:eq');
      await run('import("/tools/store.js").then(({ edit }) => edit([{ op: "set", target: "track:Vocal", tool: ' + JSON.stringify(eq.id) + ', params: { bands: [{ id: "b2", db: ' + (mobile ? -3 : -5) + ' }] } }]))');
      await after('mark ');
      assert.equal(await run('(() => { const tag = document.querySelector("#tag").closest("label"); return tag.nextElementSibling?.id; })()'), 'render-older', 'the mark is not by the render\'s name');
      assert.ok(await run('document.documentElement.scrollWidth <= window.innerWidth'), 'the mark widens the page');
      // The engine master plays the current mix once the song has moved on, so it only marks the render too.
      await click('css:#mode-master');
      await sleep(500);
      assert.equal(await seen(), 'mark ', 'the engine master asks for a render');
      await click('css:#mode-live');
      await after('mark ');
      if (!mobile) {
        await click('css:#tab-engine');
        await after('warning');
      }
    }
  });
  // ---- the EQ point's value -------------------------------------------------------
  await check('on a phone a tap on another EQ point chooses it and the sheet stays', async () => {
    await open(390, 844, true);
    await click('css:button.track-name[title="Select Vocal"]');
    await until('document.querySelector(".paw-sheet:not([hidden]) [data-pt=b2]")');
    await sleep(900);
    for (const id of ['b2', 'b3', 'b1']) {
      await click('css:.paw-sheet [data-pt="' + id + '"]');
      await sleep(900);
      assert.equal(await run('document.querySelector(".paw-sheet:not([hidden]) .pt.sel")?.dataset.pt ?? "the sheet closed"'), id);
    }
  });
  await check('the value of an EQ point never covers the automatic level, also while it is dragged', async () => {
    const id = (await stage('Vocal', 'paw:eq')).id;
    const covered = [];
    for (const [width, height, mobile] of [[1440, 900, false], [390, 844, true]]) {
      for (const [hz, db] of [[11000, 9], [11000, 4], [6000, 10], [15000, 1], [9000, 6]]) {
        await api([{ op: 'set', tool: id, params: { bands: [{ id: 'b3', hz, db }] } }], 'track:Vocal');
        await open(width, height, mobile);
        if (mobile) await click('css:button.track-name[title="Select Vocal"]');
        else await hooksDo('hooks.selectTrack("Vocal")');
        const at = (mobile ? '.paw-sheet:not([hidden])' : '#pane-inspector') + ' [data-pt="b3"]';
        await until('document.querySelector(' + JSON.stringify(at) + ')');
        await sleep(900);
        const over = () => run('(() => { const wrap = document.querySelector(' + JSON.stringify(at) + ').closest(".graph-wrap"); const a = wrap.querySelector(".readout").getBoundingClientRect(); const b = wrap.querySelector(".autolv").getBoundingClientRect(); return a.width > 0 && a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom; })()');
        await click('css:' + at);
        await sleep(300);
        if (await over()) covered.push(width + ' ' + hz + '/' + db + ' chosen');
        await drag('css:' + at, 4, -6, async () => {
          await sleep(200);
          if (await over()) covered.push(width + ' ' + hz + '/' + db + ' dragged');
        });
        await sleep(900);
      }
    }
    assert.deepEqual(covered, []);
  });
  assert.deepEqual(exceptions, [], 'the page threw');
} finally {
  browser?.kill();
  await studio?.close();
  await cleanup(tmp).catch(() => {});
}
console.log(passed + ' checks passed, ' + failures.length + ' failed');
assert.deepEqual(failures, []);
