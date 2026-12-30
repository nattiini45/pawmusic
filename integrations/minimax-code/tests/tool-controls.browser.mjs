// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/tool-controls.browser.mjs
// Every control of every built tool under All controls, moved by mouse, keyboard, typed entry and touch, and read
// back from song.json. Each gesture is one Undo step. TOOLS=paw:eq,paw:comp narrows the run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const tmp = await tempDir('paw-controls-');
const dir = join(tmp, 'song');
const dataDir = join(tmp, 'data');
const failures = [];
const exceptions = [];
const tried = { mouse: 0, keys: 0, typed: 0, touch: 0 };
let studio;
let browser;

try {
  const note = (beat, dur, pitch, vel, ch = 0) => ({ beat, dur, pitch, vel, ch, track: 0 });
  await makeSong({ python: findPython(), root: dir, name: 'Control Checks', bpm: 100, bars: 2, tracks: [
    { id: 'Vocal', engine: { type: 'synth', name: 'saw_lead', preset: null, params: {} }, gain_db: -8, notes: [note(0, 3, 69, 100), note(4, 3, 72, 100)] },
    { id: 'Key', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, gain_db: -6, notes: [note(0, 0.2, 36, 120, 9), note(2, 0.2, 36, 120, 9)] },
  ] });
  studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
  const probe = async () => (await song()).tracks.Vocal.fx.find((s) => s.id === 'probe');
  const journalFile = join(dataDir, 'journal', 'demo.jsonl');
  const steps = async () => (existsSync(journalFile) ? (await readFile(journalFile, 'utf8')).split('\n').filter((line) => line.includes('"kind"')).length : 0);
  const info = async () => (await get(studio.base, '/api/tools?id=demo')).data;
  const api = async (ops) => {
    const res = await post(studio.base, '/api/tools/edit', { id: 'demo', target: 'track:Vocal', ops, base: (await info()).channels['track:Vocal'].base });
    assert.ok(res.status === 200, JSON.stringify(res.data).slice(0, 400));
  };
  const catalogue = await info();
  const only = process.env.TOOLS ? process.env.TOOLS.split(',') : null;
  const kinds = catalogue.tools.filter((t) => t.status !== 'stub' && (!only || only.includes(t.kind)));
  assert.ok(kinds.length, 'no built tools');

  const render = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.ok(render.status < 300, JSON.stringify(render.data));
  for (let i = 0; ; i++) {
    const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
    if (jobs.length && jobs.every((job) => job.status !== 'running')) break;
    assert.ok(i < 900, 'render did not finish');
    await sleep(200);
  }

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile'),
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
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await run('Boolean(' + expression + ')').catch(() => false)) return;
    throw new Error('never: ' + expression + (exceptions.length ? '; the page threw ' + exceptions[0].split('\n').slice(0, 3).join(' ') : ''));
  };

  let touch = false;
  let pane = '#pane-inspector';
  const tap = async ({ x, y }) => {
    if (touch) {
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await sleep(30);
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
  };
  const key = async (name, code, vk, repeats = 1) => {
    for (let i = 0; i < repeats; i++) await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: vk, autoRepeat: i > 0, ...(name === ' ' ? { text: ' ' } : name === 'Enter' ? { text: '\r' } : {}) });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk });
  };

  // The rows under All controls, found again for each gesture because a save draws the Channel afresh. Only the
  // first item of a group is listed; the others are built the same way.
  const ROWS = () => '(() => { const tool = document.querySelector(' + JSON.stringify(pane + ' [data-tool="probe"]') + '); if (!tool) return [];'
    + ' return [...tool.querySelectorAll(".all-block [data-control]")].filter((el) => { const card = el.closest(".band-card"); return !card || card === card.parentElement.firstElementChild; }); })()';
  const list = () => run(ROWS() + '.map((el) => ({ name: el.dataset.control, group: Boolean(el.closest(".band-card, [data-group]")), standard: Boolean(el.closest(".standard")),'
    + ' type: el.querySelector("ui-slider") ? "slider" : el.querySelector("ui-switch") ? "switch" : el.querySelector("ui-segmented-control") ? "seg" : el.querySelector("ui-menu") ? "menu" : "none",'
    + ' labelled: [...el.querySelectorAll("ui-slider-thumb, ui-number-input input, ui-switch, ui-segmented-control, button.mn-trigger")].every((c) => (c.getAttribute("aria-label") || c.querySelector("input")?.getAttribute("aria-label") || "").includes(" › ")) }))');
  const inRow = (i, body) => run('(() => { const row = ' + ROWS() + '[' + i + ']; ' + body + ' })()');
  // In the phone's sheet only its own list is scrolled, as a finger does; scrollIntoView would also move the sheet.
  const centre = (i, pick) => inRow(i, 'const el = ' + pick + '; if (!el) return null; const list = el.closest(".sheet-scroll");'
    + ' if (list) list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 2; else el.scrollIntoView({ block: "center" });'
    + ' const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, left: r.x, w: r.width };');
  const fraction = (i) => inRow(i, 'const c = row.querySelector("ui-slider-control").getBoundingClientRect(); const t = row.querySelector("ui-slider-thumb").getBoundingClientRect(); return (t.x + t.width / 2 - c.x) / c.width;');

  // Only the menu's own list is scrolled: scrollIntoView would also scroll the Channel, and the menu follows its key.
  const openMenuItem = async () => run('(() => { const items = [...document.querySelectorAll("ui-menu-item")].filter((e) => e.getClientRects().length); const now = items.findIndex((e) => e.textContent === window.__now); const want = now === 0 ? 1 : 0;'
    + ' const el = items[want]; if (!el) return null; const list = el.closest("ui-menu-content"); const off = el.getBoundingClientRect().top - list.getBoundingClientRect().top; if (off < 0 || off + el.offsetHeight > list.clientHeight) list.scrollTop += off; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, want, text: el.textContent }; })()');

  const gestures = {
    async pointer(i, row) {
      if (row.type === 'slider') {
        const f = await fraction(i);
        const at = await centre(i, 'row.querySelector("ui-slider-control")');
        await tap({ x: at.left + at.w * (f > 0.5 ? 0.22 : 0.78), y: at.y });
      } else if (row.type === 'switch') await tap(await centre(i, 'row.querySelector("ui-switch")'));
      else if (row.type === 'seg') await tap(await centre(i, '[...row.querySelectorAll("ui-segmented-control-item")].find((e) => !e.hasAttribute("data-checked"))'));
      else {
        await inRow(i, 'window.__now = row.querySelector("button.mn-trigger").textContent.trim();');
        await tap(await centre(i, 'row.querySelector("button.mn-trigger")'));
        await until('[...document.querySelectorAll("ui-menu-item")].some((e) => e.getClientRects().length)', 3000);
        await sleep(250);
        await tap(await openMenuItem());
      }
    },
    async keys(i, row) {
      if (row.type === 'slider') {
        const f = await fraction(i);
        await inRow(i, 'const t = row.querySelector("ui-slider-thumb"); t.scrollIntoView({ block: "center" }); (t.querySelector("input") || t).focus();');
        if (f > 0.5) await key('PageDown', 'PageDown', 34, 2); else await key('PageUp', 'PageUp', 33, 2);
      } else if (row.type === 'switch') {
        await inRow(i, 'const s = row.querySelector("ui-switch"); s.scrollIntoView({ block: "center" }); s.focus();');
        await key(' ', 'Space', 32);
      } else if (row.type === 'seg') {
        const last = await inRow(i, 'const items = [...row.querySelectorAll("ui-segmented-control-item")]; const at = items.findIndex((e) => e.hasAttribute("data-checked")); const el = items[Math.max(0, at)]; el.scrollIntoView({ block: "center" }); el.focus(); return at === items.length - 1;');
        if (last) await key('ArrowLeft', 'ArrowLeft', 37); else await key('ArrowRight', 'ArrowRight', 39);
        await sleep(120);
        const moved = await inRow(i, 'const el = document.activeElement.closest("ui-segmented-control-item"); return Boolean(el) && !el.hasAttribute("data-checked");');
        if (moved) await key(' ', 'Space', 32);
      } else {
        await inRow(i, 'window.__now = row.querySelector("button.mn-trigger").textContent.trim(); const b = row.querySelector("button.mn-trigger"); b.scrollIntoView({ block: "center" }); b.focus();');
        await key('Enter', 'Enter', 13);
        await until('[...document.querySelectorAll("ui-menu-item")].some((e) => e.getClientRects().length)', 3000);
        await sleep(250);
        const wanted = await openMenuItem();
        for (let n = 0; n < 30; n++) {
          if ((await run('document.activeElement?.closest("ui-menu-item")?.textContent ?? null')) === wanted.text) break;
          await key('ArrowDown', 'ArrowDown', 40);
          await sleep(40);
        }
        await key('Enter', 'Enter', 13);
      }
    },
    async typed(i, row, spec, now) {
      const span = spec.max - spec.min;
      const low = spec.min + span * 0.3;
      const want = Math.abs(now - low) > span * 0.05 ? low : spec.min + span * 0.6;
      const step = spec.step || 0.01;
      const text = String(Number((Math.round(want / step) * step).toFixed(step < 0.1 ? 2 : step < 1 ? 1 : 0)));
      await inRow(i, 'const input = row.querySelector("ui-number-input input"); input.scrollIntoView({ block: "center" }); input.focus(); input.select();');
      await cdp('Input.insertText', { text });
      await key('Enter', 'Enter', 13);
    },
  };

  // The value the song holds now for this row, its default when nothing is stored.
  const value = async (tool, row) => {
    const stage = await probe();
    const group = row.group ? tool.groups[0] : null;
    const controls = row.standard ? catalogue.standard : group ? group.controls : tool.controls;
    const spec = controls.find((c) => c.name === row.name);
    const holder = row.standard ? stage : group ? stage.params?.[group.name]?.[0] : stage.params;
    return { spec, now: holder?.[row.name] ?? spec.default };
  };

  const gesture = async (tool, i, row, mode) => {
    const name = tool.kind + ' ' + (row.group ? 'first item ' : '') + row.name + ' by ' + mode;
    try {
      const was = await value(tool, row);
      const before = await steps();
      await gestures[mode === 'mouse' || mode === 'touch' ? 'pointer' : mode](i, row, was.spec, Number(was.now));
      let changed = false;
      for (const end = Date.now() + 6000; Date.now() < end && !changed; await sleep(80)) {
        changed = (await steps()) > before && JSON.stringify((await value(tool, row)).now) !== JSON.stringify(was.now);
      }
      assert.ok(changed, 'the song kept ' + JSON.stringify(was.now));
      await sleep(400);
      assert.equal(await steps(), before + 1, 'more than one Undo step');
      // The save draws the Channel again. The keyboard stays on its control; a finger brings up no keyboard.
      if (mode === 'keys') assert.equal(await inRow(i, 'return row.contains(document.activeElement);'), true, 'the keyboard lost its place');
      if (mode === 'touch') assert.equal(await run('document.querySelector(".paw-sheet").parentElement.hasAttribute("data-keyboard")'), false, 'the sheet made room for a keyboard');
      tried[mode] += 1;
    } catch (error) {
      failures.push(name + ': ' + error.message.split('\n')[0]);
      if (process.env.SHOTS && failures.length < 6) {
        const shot = await cdp('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(process.env.SHOTS, 'control-' + failures.length + '.png'), Buffer.from(shot.data, 'base64'));
      }
      // Close a menu left open, and nothing else: on a phone Escape would put the sheet away.
      if (await run('[...document.querySelectorAll("ui-menu-item")].some((e) => e.getClientRects().length)')) await key('Escape', 'Escape', 27);
    }
    await sleep(120);
  };

  const open = async (mobile) => {
    touch = mobile;
    pane = mobile ? '.paw-sheet' : '#pane-inspector';
    const [width, height] = mobile ? [390, 844] : [1440, 900];
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    await cdp('Page.navigate', { url: studio.base + '/dashboard' });
    await until('document.querySelector("button.track-name") && !document.querySelector("#play").disabled', 60000);
    await sleep(500);
    if (mobile) {
      await run('document.querySelector(\'button.track-name[title="Select Vocal"]\').click()');
      await until('document.querySelector(".paw-sheet:not([hidden]) [data-tool=probe]")');
      await sleep(900);
    } else {
      await run('import("/hooks.js").then(({ hooks }) => hooks.selectTrack("Vocal"))');
      await until('document.querySelector("#pane-inspector [data-tool=probe]")');
    }
    await run('(() => { const b = document.querySelector(' + JSON.stringify(pane) + ' + \' [aria-label="Vocal › All controls"]\'); if (b.getAttribute("aria-pressed") !== "true") b.click(); })()');
    await until('document.querySelector(' + JSON.stringify(pane + ' [data-tool=probe] .all-block [data-control]') + ')');
    await sleep(300);
  };

  for (const tool of kinds) {
    const old = (await song()).tracks.Vocal.fx || [];
    if (old.length) await api(old.map((s) => ({ op: 'remove', tool: s.id })));
    await api([{ op: 'add', tool: tool.kind, id: 'probe', ...(tool.kind === 'paw:room' ? { key: { track: 'Key' } } : {}) }]);
    for (const group of tool.groups || []) {
      if ((await probe()).params?.[group.name]?.length) continue;
      await api([{ op: 'set', tool: 'probe', params: { [group.name]: [{ id: 'i1' }] } }]);
    }
    for (const mobile of [false, true]) {
      await open(mobile);
      const rows = await list();
      const wanted = [...tool.controls.filter((c) => !(tool.kind === 'paw:multiband' && /^split\d/.test(c.name))).map((c) => c.name),
        ...(tool.groups?.[0]?.controls || []).filter((c) => !(tool.kind === 'paw:eq' && ['on', 'solo'].includes(c.name))).map((c) => c.name), 'mix', 'scope'];
      const shown = new Set(rows.map((r) => r.name));
      // Nothing under All controls may reach past its own list: on a phone that widens the whole page.
      const over = await run('(() => { const block = document.querySelector(' + JSON.stringify(pane + ' [data-tool="probe"] .all-block') + '); const edge = block.getBoundingClientRect().right;'
        + ' return [...block.querySelectorAll("[data-control]")].filter((el) => [...el.querySelectorAll("*")].some((c) => c.getClientRects().length && c.getBoundingClientRect().right > edge + 0.5)).map((el) => el.dataset.control); })()');
      for (const name of over) failures.push(tool.kind + ' ' + name + (mobile ? ' on a phone' : '') + ': reaches past All controls');
      if (mobile && (await run('document.documentElement.scrollWidth')) > 390) failures.push(tool.kind + ': the page is wider than the phone');
      for (const name of wanted) if (!shown.has(name)) failures.push(tool.kind + ' ' + name + (mobile ? ' on a phone' : '') + ': not under All controls');
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row.labelled || row.type === 'none') failures.push(tool.kind + ' ' + row.name + ': a control has no stable name');
        for (const mode of mobile ? ['touch'] : ['mouse', 'keys', ...(row.type === 'slider' ? ['typed'] : [])]) await gesture(tool, i, row, mode);
      }
      console.log(tool.kind + (mobile ? ' phone ' : ' desktop ') + rows.length + ' rows, ' + failures.length + ' failures so far');
    }
  }
  assert.deepEqual(exceptions, [], 'the page threw');
} finally {
  browser?.kill();
  await studio?.close();
  await cleanup(tmp).catch(() => {});
}
console.log('gestures read back: ' + JSON.stringify(tried));
for (const line of failures) console.log('FAIL ' + line);
assert.equal(failures.length, 0, failures.length + ' controls failed');
