// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/strip-effects.browser.mjs
// Every effect on a Mixer strip (tracks, returns, master; all three layouts and phone) can be seen, opened alone with
// its controls, switched off and on, and added from the strip. Built-in tools and older effects. Uses synthetic MIDI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const synth = { type: 'synth', name: 'pluck', preset: null, params: {} };
const notes = [{ beat: 0, dur: 2, pitch: 48, vel: 100, ch: 0, track: 0 }];
const KEYS = [
  { fx: 'HighpassFilter', cutoff_frequency_hz: 90 },
  { fx: 'paw:eq', id: 'eq-1', params: { bands: [{ id: 'b1', type: 'bell', hz: 800, db: -2 }] } },
  { fx: 'paw:comp', id: 'comp-1' },
  { fx: 'Reverb', room_size: 0.3, wet_level: 0.2 },
  { fx: 'Delay', delay_seconds: 0.25, mix: 0.2 },
  { fx: 'Gain', gain_db: -1 },
];
const NAMES = ['HighpassFilter', 'EQ', 'Compressor', 'Reverb', 'Delay', 'Gain'];

const tmp = await tempDir('paw-strip-fx-');
const dir = join(tmp, 'song');
const failures = [];
const exceptions = [];
let studio;
let browser;

try {
  await makeSong({ python: findPython(), root: dir, name: 'Strip Effects', bpm: 100, bars: 2, tracks: [
    { id: 'keys', engine: synth, notes, fx: KEYS, sends: { room: -12 } },
    { id: 'bass', engine: synth, notes, fx: [{ fx: 'Compressor', threshold_db: -20 }] },
    { id: 'pad', engine: synth, notes },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const ok = async (path, body) => { const res = await post(studio.base, path, body); assert.ok(res.status < 300, path + ' ' + JSON.stringify(res.data)); return res.data; };
  // Each view starts from the same chains, whatever the one before added or switched.
  const reset = async () => {
    await ok('/api/track/fx', { id: 'demo', track: 'keys', fx: KEYS });
    await ok('/api/track/fx', { id: 'demo', track: 'pad', fx: [] });
    await ok('/api/song/returns', { id: 'demo', returns: { room: { chain: 'builtin:room', gain_db: 0 }, plain: { chain: [{ fx: 'Chorus' }], gain_db: -3 } } });
    await ok('/api/song/master', { id: 'demo', master: { fx: [{ fx: 'Compressor', threshold_db: -12 }, { fx: 'HighShelfFilter', gain_db: 1 }, { fx: 'PeakFilter' }, { fx: 'Gain', gain_db: 0 }] } });
  };
  const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
  const chainOf = async (target) => {
    const data = await song();
    return target === 'master' ? data.master.fx : target.startsWith('return:') ? data.returns[target.slice(7)].chain : data.tracks[target].fx || [];
  };

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile'),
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
  const run = async (expression) => {
    const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await run('Boolean(' + expression + ')').catch(() => false)) return;
    throw new Error('never: ' + expression);
  };
  const saved = async (read, want, label) => {
    let got;
    for (const end = Date.now() + 8000; Date.now() < end; await sleep(150)) {
      got = JSON.stringify(await read());
      if (got === JSON.stringify(want)) return;
    }
    failures.push(label + ': saved ' + got + ', expected ' + JSON.stringify(want));
  };
  const q = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const label = (name) => '[aria-label="' + name.replace(/"/g, '\\"') + '"]';
  let phone = false;
  const press = async (x, y) => {
    if (phone) {
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await sleep(60);
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
  };
  const spot = (selector) => run('(() => { const el = ' + q(selector) + '; if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; })()');
  const click = async (selector) => {
    await until(q(selector));
    const at = await spot(selector);
    await press(at.x, at.y);
    return at;
  };
  const key = async (keyName, code, vk) => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code, windowsVirtualKeyCode: vk, text: keyName === 'Enter' ? '\r' : keyName === ' ' ? ' ' : undefined });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk });
  };
  const SHEET = '.paw-sheet[data-open]';
  const sheetText = () => run('(() => { const el = ' + q(SHEET + ' [data-effect-panel]') + '; return el ? el.getAttribute("data-effect-panel") : ""; })()');
  const controls = () => run('[...document.querySelectorAll(' + JSON.stringify(SHEET + ' [data-effect-panel] :is(input, [role=slider], ui-slider-thumb, ui-switch)') + ')].map((el) => el.getAttribute("aria-label") || el.closest("[aria-label]")?.getAttribute("aria-label") || "").filter(Boolean)');
  const close = async () => {
    await key('Escape', 'Escape', 27);
    await until('!' + q(SHEET));
    // The sheet covers the page until it has slid away.
    await until('!document.querySelector(".paw-sheet:not([hidden])")');
    await sleep(250);
  };
  // One arrow step on the named control, or on the panel's first slider.
  const nudge = async (name) => {
    // The sheet takes the focus itself once it has come up.
    await sleep(500);
    if (name) await until(q(SHEET + ' ' + label(name)));
    const ok = await run('(() => { const root = ' + q(SHEET + ' [data-effect-panel]') + '; const host = ' + (name ? 'root.querySelector(' + JSON.stringify(label(name)) + ')' : 'root.querySelector("ui-slider-thumb, [role=slider], input[type=range]")') +
      '; if (!host) return false; const el = host.matches("input,[tabindex]") ? host : host.querySelector("input,[tabindex]") || host; el.focus(); return el.contains(document.activeElement); })()');
    if (!ok) throw new Error('no slider ' + (name || 'in the panel'));
    await key('ArrowRight', 'ArrowRight', 39);
  };
  const strip = (channel) => '#mixer-view .mixer-rail section[aria-label="' + channel + '"]';
  const openName = (channel, n, fx) => 'Open ' + channel + ' effect ' + n + ': ' + fx;
  const powerName = (channel, n, fx) => channel + ' effect ' + n + ' ' + fx + ' on';

  const load = async (layout) => {
    await cdp('Page.navigate', { url: studio.base + '/dashboard' });
    await until("document.querySelector('#play:enabled') && import('/state.js').then((s) => Boolean(s.state.song))");
    await until("(document.querySelector('#view-mixer').click(), Boolean(document.querySelector('#mixer-view .mixer-rail .strip.track')))");
    await run('[...document.querySelectorAll("#mixer-view .mixer-head button")].find((b) => b.textContent === ' + JSON.stringify(layout) + ')?.click()');
    await sleep(900);
  };

  const views = [
    { name: 'desktop strips', layout: 'Strips + detail', metrics: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, full: true },
    { name: 'desktop console', layout: 'Console', metrics: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false } },
    { name: 'desktop compact', layout: 'Compact', metrics: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false } },
    { name: 'phone', layout: 'Strips + detail', metrics: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } },
  ];
  for (const view of views) {
    phone = view.metrics.mobile;
    await cdp('Emulation.setDeviceMetricsOverride', view.metrics);
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: phone, maxTouchPoints: phone ? 5 : 1 });
    const step = async (name, fn) => {
      try { await fn(); } catch (error) { failures.push(view.name + ' ' + name + ': ' + error.message); await run('document.querySelector(' + JSON.stringify(SHEET) + ')') ; await key('Escape', 'Escape', 27); await sleep(400); }
    };
    await reset();
    await load(view.layout);

    await step('every effect listed', async () => {
      const names = await run('[...document.querySelectorAll(' + JSON.stringify(strip('keys channel strip') + ' button.fx-open') + ')].map((b) => b.textContent)');
      assert.deepEqual(names, NAMES);
      assert.equal(await run('document.querySelectorAll(' + JSON.stringify(strip('plain return strip') + ' button.fx-open') + ').length'), 1);
      assert.equal(await run('document.querySelectorAll(' + JSON.stringify(strip('room return strip') + ' button.fx-open') + ').length'), 3);
      assert.equal(await run('document.querySelectorAll("#mixer-view .strip.master button.fx-open").length'), 4);
    });

    await step('open an older effect alone', async () => {
      await click(label(openName('keys', 4, 'Reverb')));
      await until(q(SHEET + ' [data-effect-panel="track:keys/3"]'));
      const names = await controls();
      assert.ok(names.some((n) => n.startsWith('keys › Reverb › Room size')), 'no Room size control: ' + JSON.stringify(names));
      assert.ok(names.every((n) => n.startsWith('keys › Reverb')), 'controls of another effect: ' + JSON.stringify(names));
      const before = (await chainOf('keys'))[3].room_size;
      await nudge('keys › Reverb › Room size');
      await saved(async () => (await chainOf('keys'))[3].room_size > before, true, view.name + ' Reverb room size step');
      await close();
      assert.ok(await run('document.activeElement === ' + q(label(openName('keys', 4, 'Reverb')))), 'focus did not come back to the effect: ' + await run('document.activeElement.outerHTML.slice(0, 160)'));
    });

    await step('open a tool alone with Enter', async () => {
      await run(q(label(openName('keys', 3, 'Compressor'))) + '.focus()');
      await key('Enter', 'Enter', 13);
      await until(q(SHEET + ' [data-effect-panel="track:keys/2"] section.tool'));
      assert.equal(await run('document.querySelectorAll(' + JSON.stringify(SHEET + ' section.tool') + ').length'), 1);
      await sleep(400);
      const before = JSON.stringify((await chainOf('keys'))[2].params || {});
      await nudge('keys › Compressor › Threshold');
      await saved(async () => JSON.stringify((await chainOf('keys'))[2].params || {}) !== before, true, view.name + ' Compressor step');
      await close();
    });

    await step('switch off and on from the strip', async () => {
      for (const [target, channel, n, fx, index] of [['keys', 'keys', 4, 'Reverb', 3], ['keys', 'keys', 2, 'EQ', 1], ['master', 'Master', 4, 'Gain', 3], ['return:plain', 'plain', 1, 'Chorus', 0]]) {
        const name = label(powerName(channel, n, fx));
        await until(q(name));
        const at = await spot(name);
        assert.ok(at.w >= (phone ? 24 : 12) && at.h >= (phone ? 30 : 14), 'power target of ' + fx + ' is ' + at.w + 'x' + at.h);
        const where = () => run('JSON.stringify({ scroll: scrollY, mixer: document.querySelector("#mixer-view").getBoundingClientRect().top, height: document.documentElement.scrollHeight })');
        const place = () => run('(() => { const r = ' + q(name) + '.getBoundingClientRect(); return [r.left, r.top]; })()');
        const [left, top] = await place();
        const from = await where();
        await press(at.x, at.y);
        await saved(async () => Boolean((await chainOf(target))[index].bypass), true, view.name + ' ' + channel + ' ' + fx + ' off');
        await sleep(700);
        assert.equal(await run(q(name) + '.getAttribute("aria-pressed")'), 'false');
        assert.ok(!(await run('Boolean(' + q(SHEET) + ')')), 'switching opened the effect');
        const [across, down] = await place();
        assert.ok(Math.abs(across - left) <= 2 && Math.abs(down - top) <= 2, fx + ' switch moved under the finger: ' + [left, top] + ' to ' + [across, down] + ' ' + from + ' ' + await where());
        await press(at.x, at.y);
        await saved(async () => Boolean((await chainOf(target))[index].bypass), false, view.name + ' ' + channel + ' ' + fx + ' on again');
        await sleep(700);
      }
    });

    await step('return and master effects open', async () => {
      await click(strip('plain return strip') + ' button.fx-open');
      await until(q(SHEET + ' [data-effect-panel="return:plain/0"]'));
      const before = (await chainOf('return:plain'))[0].rate_hz ?? 1;
      await nudge('plain return › Chorus › Rate');
      await saved(async () => (await chainOf('return:plain'))[0].rate_hz > before, true, view.name + ' return Chorus rate step');
      await close();
      await click(label(openName('Master', 1, 'Compressor')));
      await until(q(SHEET + ' [data-effect-panel="master/0"]'));
      const was = (await chainOf('master'))[0].threshold_db;
      await nudge('Master › Compressor › Threshold');
      await saved(async () => (await chainOf('master'))[0].threshold_db > was, true, view.name + ' master Compressor threshold step');
      await close();
    });

    if (!view.full) continue;

    await step('the detail panel opens the same effect', async () => {
      await click(strip('keys channel strip') + ' button.strip-name');
      await click(label('Open keys insert 4: Reverb'));
      await until(q(SHEET + ' [data-effect-panel="track:keys/3"]'));
      await close();
      assert.ok(await run('document.activeElement === ' + q(label('Open keys insert 4: Reverb'))), 'focus did not come back to the insert');
    });

    await step('the open effect stays in view when it moves, and closes when it is removed', async () => {
      const fromMenu = async (value) => {
        await click(SHEET + ' ' + label('keys › Compressor › Settings and more'));
        const item = 'ui-menu-content[data-open] ui-menu-item[value="' + value + '"]';
        await until(q(item));
        await sleep(300);
        const at = await run('(() => { const r = ' + q(item) + '.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
        await press(at.x, at.y);
      };
      await click(label(openName('keys', 3, 'Compressor')));
      await until(q(SHEET + ' [data-effect-panel="track:keys/2"] section.tool'));
      await sleep(500);
      await fromMenu('up');
      await saved(async () => (await chainOf('keys'))[1].fx, 'paw:comp', view.name + ' Compressor moved earlier');
      await sleep(1500);
      assert.equal(await sheetText(), 'track:keys/1');
      await fromMenu('remove');
      await saved(async () => (await chainOf('keys')).some((s) => s.fx === 'paw:comp'), false, view.name + ' Compressor removed');
      await until('!' + q(SHEET));
    });

    await step('preset return writes out its own effects on the first change', async () => {
      await click(label(openName('room', 2, 'Reverb')));
      await until(q(SHEET + ' [data-effect-panel="return:room/1"]'));
      assert.equal(await chainOf('return:room'), 'builtin:room');
      await nudge('room return › Reverb › Room size');
      await saved(async () => { const chain = await chainOf('return:room'); return Array.isArray(chain) && chain.map((s) => s.fx).join() + ' ' + (chain[1].room_size > 0.35); }, 'HighpassFilter,Reverb,LowpassFilter true', 'room preset');
      await close();
    });

    await step('add from the strip', async () => {
      for (const [target, channel, menuName, value, fx] of [['pad', 'pad', 'Add effect to pad', 'Delay', 'Delay'], ['pad', 'pad', 'Add effect to pad', 'paw:eq', 'paw:eq'], ['pad', 'pad', 'Add effect to pad', 'paw:string_detail', 'paw:string_detail'], ['return:plain', 'plain return', 'Add effect to plain return', 'Reverb', 'Reverb'], ['master', 'Master', 'Add effect to Master', 'Gain', 'Gain']]) {
        const before = (await chainOf(target)).map((s) => s.fx);
        await click(label(menuName));
        const item = 'ui-menu-content[data-open] ui-menu-item[value="' + value + '"]';
        await until(q(item));
        await run(q(item) + '.scrollIntoView({ block: "nearest" })');
        await sleep(300);
        const at = await run('(() => { const r = ' + q(item) + '.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
        await press(at.x, at.y);
        await saved(async () => (await chainOf(target)).map((s) => s.fx), [...before, fx], 'add ' + value + ' to ' + channel);
        await until(q(SHEET + ' [data-effect-panel="' + target.replace(/^(?!return:|master)/, 'track:') + '/' + before.length + '"]'));
        await close();
      }
      assert.equal((await chainOf('pad')).find((s) => s.fx === 'paw:string_detail').notes_from, 'pad', 'String Detail on a MIDI track follows its notes');
    });

    // With only built-in reverbs and no tool in the song, Live measures the returns itself and has to be told of a change.
    await step('a return effect switched on the strip reaches a loaded Live mix', async () => {
      await ok('/api/track/fx', { id: 'demo', track: 'keys', fx: [] });
      await ok('/api/song/master', { id: 'demo', master: { fx: [] } });
      await ok('/api/song/returns', { id: 'demo', returns: { plain: null } });
      await load(view.layout);
      // The chains Live's returns were last asked for.
      const asked = (test) => run("import('/live.js').then(({ live }) => " + test + ")");
      const holds = async (test, ms) => {
        for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await asked(test)) return;
        throw new Error('never: ' + test);
      };
      await click('#play');
      await holds("live.rack.buses.has('room')", 20000);
      assert.ok(!(await asked("live.rack.signature.includes('bypass')")), 'the room return is already bypassed');
      await click(label(powerName('room', 2, 'Reverb')));
      await saved(async () => Boolean((await chainOf('return:room'))[1]?.bypass), true, view.name + ' room Reverb off');
      await holds("live.rack.signature.includes('bypass')", 8000);
      await click('#play');
    });

    await step('a locked track opens read only', async () => {
      await ok('/api/track/lock', { id: 'demo', track: 'bass', locked: true });
      await load(view.layout);
      assert.ok(await run(q(label(powerName('bass', 1, 'Compressor'))) + '.disabled'), 'power is not disabled');
      assert.ok(await run(q(label('Add effect to bass')) + '.disabled'), 'add is not disabled');
      const before = JSON.stringify(await chainOf('bass'));
      await click(label(openName('bass', 1, 'Compressor')));
      await until(q(SHEET + ' [data-effect-panel="track:bass/0"]'));
      await nudge('bass › Compressor › Threshold').catch(() => {});
      await sleep(900);
      assert.equal(JSON.stringify(await chainOf('bass')), before);
      await close();
      await ok('/api/track/lock', { id: 'demo', track: 'bass', locked: false });
    });
  }
  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  await send('Browser.close');
} finally {
  if (browser && browser.exitCode === null) {
    await Promise.race([new Promise((resolve) => browser.once('exit', resolve)), sleep(1000)]);
    if (browser.exitCode === null) browser.kill();
  }
  await studio?.close();
  for (let i = 0; i < 10; i++) {
    try { await cleanup(tmp); break; }
    catch (error) { if (i === 9) throw error; await sleep(350); }
  }
}
assert.deepEqual(failures, []);
console.log('PASS: every effect on a strip can be reached, opened alone, switched and added');
