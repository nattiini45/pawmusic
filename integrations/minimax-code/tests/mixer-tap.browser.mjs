// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/mixer-tap.browser.mjs
// A tap on a Mixer strip's M or S saves the song, rebuilds the Mixer and raises the out-of-date banner above it.
// Through all of that the tapped control stays under the finger and keeps focus, so a second tap on the same spot
// undoes the first and edits nothing else. Phone (touch) and desktop (mouse), page at the top and scrolled, plus the
// keyboard and an intended send edit. Uses an isolated profile and synthetic MIDI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const beats = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const tmp = await tempDir('paw-mixer-tap-');
const dir = join(tmp, 'song');
let studio;
let browser;
const failures = [];
try {
  await makeSong({ python: findPython(), root: dir, name: 'Tap Strips', bpm: 100, bars: 2, tracks: [
    { id: 'drums', engine: synth('kit'), notes: beats(16, (i) => ({ beat: i / 2, dur: 0.25, pitch: i % 4 ? 42 : 36, vel: 100, ch: 9, track: 0 })) },
    { id: 'bass', engine: synth('sub_bass'), notes: beats(4, (i) => ({ beat: i * 2, dur: 1.6, pitch: 36 + (i % 2) * 5, vel: 100, ch: 0, track: 0 })) },
    { id: 'keys', engine: synth('pluck'), sends: { room: -12 }, notes: beats(16, (i) => ({ beat: i / 2, dur: 0.4, pitch: [60, 64, 67, 72][i % 4], vel: 90, ch: 0, track: 0 })) },
    { id: 'pad', engine: synth('pad'), sends: { hall: -6 }, notes: [{ beat: 0, dur: 7.5, pitch: 48, vel: 80, ch: 0, track: 0 }] },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const disk = async (id) => {
    const item = JSON.parse(await readFile(join(dir, 'song.json'), 'utf8')).tracks[id];
    return JSON.stringify({ mute: item.mute, solo: item.solo, gain_db: item.gain_db, pan: item.pan, sends: item.sends });
  };
  const journal = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries;
  // A fresh render makes the next edit raise the out-of-date banner, so every case below sees it appear.
  const render = async () => {
    const res = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
    assert.ok(res.status < 300, JSON.stringify(res.data));
    for (let i = 0; ; i++) {
      const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
      if (jobs.length && jobs.every((job) => job.status !== 'running')) {
        assert.ok(jobs.every((job) => job.status === 'done'), JSON.stringify(jobs).slice(0, 600));
        return;
      }
      assert.ok(i < 900, 'render did not finish');
      await sleep(200);
    }
  };
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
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
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 15000);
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
  async function evaluate(expression) {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  async function until(expression) {
    for (let i = 0; i < 250; i++) {
      if (await evaluate(expression)) return;
      await sleep(200);
    }
    throw new Error(expression + ' timed out. ' + JSON.stringify(exceptions));
  }
  const settle = () => evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
  const look = (selector) => evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + ');' +
    ' const box = el.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2, top: box.top, scrollY,' +
    ' pressed: el.getAttribute("aria-pressed"), value: el.value, focused: document.activeElement === el, ring: el.matches(":focus-visible") }; })()');
  const hit = (x, y, selector) => evaluate('document.elementFromPoint(' + x + ', ' + y + ') === document.querySelector(' + JSON.stringify(selector) + ')');
  // Where the control sits in the viewport on every frame, from just before an action until the page has settled.
  // Sampled after the frame's callbacks (and so what the frame paints): a handler that scrolls in requestAnimationFrame
  // has already done so before the browser paints that frame.
  const watch = (selector) => evaluate('(() => { window.__tops = []; const t0 = performance.now(); (function frame() {' +
    ' requestAnimationFrame(() => setTimeout(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); window.__tops.push(el ? el.getBoundingClientRect().top : null); }, 0));' +
    ' if (performance.now() - t0 < 2000) requestAnimationFrame(frame); })(); })()');
  const tops = async () => { await sleep(2100); return evaluate('window.__tops'); };
  const banner = () => evaluate("(() => { const el = document.querySelector('#render-stale'); if (!el || el.hidden) return null;" +
    ' const box = el.getBoundingClientRect(); return { top: box.top, bottom: box.bottom }; })()');
  const key = async (code, keyName, vk) => {
    await page('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code, windowsVirtualKeyCode: vk, text: keyName === ' ' ? ' ' : undefined });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk });
  };
  const moved = (label, list, from) => {
    const worst = list.reduce((far, top) => (top !== null && Math.abs(top - from) > Math.abs(far - from) ? top : far), from);
    if (worst === null || Math.abs(worst - from) > 2) failures.push(label + ': control moved from ' + from.toFixed(1) + ' to ' + String(worst && worst.toFixed(1)) + ' px in the viewport');
  };

  const views = [
    { name: 'phone', metrics: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } },
    { name: 'desktop', metrics: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false } },
    // Safari does not focus a button on a tap. Stand-in: Chromium that drops the focus a press gives a button.
    { name: 'phone, no focus on tap', metrics: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, noFocus: true },
  ];
  for (const view of views) {
    const phone = view.metrics.mobile;
    const noFocus = view.noFocus ? await page('Page.addScriptToEvaluateOnNewDocument', { source:
      "let pressed = null; document.addEventListener('pointerdown', (event) => { pressed = event.target.closest ? event.target.closest('button') : null; }, true);" +
      " document.addEventListener('focusin', (event) => { if (pressed && event.target === pressed) { pressed = null; event.target.blur(); } }, true);" }) : null;
    await page('Emulation.setDeviceMetricsOverride', view.metrics);
    await page('Emulation.setTouchEmulationEnabled', { enabled: phone, maxTouchPoints: phone ? 5 : 1 });
    const press = async (x, y) => {
      if (phone) {
        await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await sleep(60);
        await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await page('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      }
    };
    for (const place of ['scrolled', 'top']) {
      await render();
      await page('Page.navigate', { url: studio.base + '/dashboard' });
      await until("document.querySelector('#play:enabled') && import('/state.js').then((s) => Boolean(s.state.song && s.state.render))");
      await until("(document.querySelector('#view-mixer').click(), Boolean(document.querySelector('#mixer-view .mixer-rail button.tog.mute')))");
      // The warning is for what plays the render: in Live an older render is only marked, and so it is in the engine
      // master while the live mix can stand in for it. Without that stand-in the engine master still warns.
      await evaluate("document.querySelector('#mode-master').click()");
      await evaluate("import('/state.js').then((s) => { s.state.liveOk = false; return true; })");
      await sleep(500);
      if (await banner()) failures.push(view.name + ' ' + place + ': the banner shows before any edit');
      for (const selector of ['#mixer-view .mixer-rail button.tog.mute[title="Mute keys"]', '#mixer-view .mixer-rail button.tog.solo[title="Solo bass"]']) {
        const id = selector.includes('keys') ? 'keys' : 'bass';
        await evaluate('(() => { const top = document.querySelector(' + JSON.stringify(selector) + ').getBoundingClientRect().top + scrollY;' +
          (place === 'top' ? ' window.scrollTo(0, 0);' : ' window.scrollTo(0, Math.max(0, top - Math.round(innerHeight * 0.55)));') + ' })()');
        if (view.noFocus) await evaluate('document.activeElement && document.activeElement.blur()');
        await settle();
        const start = await look(selector);
        const saved = await disk(id);
        const logged = (await journal()).length;
        const transport = await evaluate("document.querySelector('.transport').getBoundingClientRect().bottom");
        for (const tap of [1, 2]) {
          const label = view.name + ' ' + place + ' ' + selector.slice(selector.indexOf('[')) + ' tap ' + tap;
          const before = await look(selector);
          await watch(selector);
          await press(start.x, start.y);
          moved(label, await tops(), before.top);
          const after = await look(selector);
          const want = before.pressed === 'true' ? 'false' : 'true';
          if (after.pressed !== want) failures.push(label + ': aria-pressed ' + after.pressed + ', expected ' + want);
          if (!(await hit(start.x, start.y, selector))) failures.push(label + ': the tapped spot no longer holds the control');
          if (!after.focused && !view.noFocus) failures.push(label + ': focus left the control');
          const kept = view.noFocus ? await evaluate("document.activeElement === document.body ? '' : (document.activeElement.getAttribute('title') || document.activeElement.textContent.trim())") : '';
          if (kept) failures.push(label + ': a tap without focus left focus on ' + kept);
          if (after.ring) failures.push(label + ': a pointer tap left a keyboard focus ring');
          const shown = await banner();
          if (!shown) failures.push(label + ': the out-of-date banner is not shown');
          else if (transport > 0 && (shown.bottom <= 0 || shown.top >= view.metrics.height)) failures.push(label + ': the banner is outside the viewport (' + shown.top.toFixed(1) + ')');
          if (shown && !phone) {
            // Desktop: the notice hangs in one line below the playback bar and covers no control; Re-render now and the
            // Strip layout tabs above the strips are still the things a click lands on.
            const now = await evaluate("(() => { const b = document.querySelector('#render-stale').getBoundingClientRect(); const t = document.querySelector('.transport').getBoundingClientRect();" +
              " const r = document.querySelector('#render-stale-rerender').getBoundingClientRect(); const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);" +
              " const tabs = document.querySelector('#mixer-view .mixer-head').getBoundingClientRect();" +
              " return { below: b.top >= t.bottom - 1, gap: tabs.top - b.bottom, button: at === document.querySelector('#render-stale-rerender') || !!at?.closest('#render-stale-rerender')," +
              " top: scrollY }; })()");
            if (!now.below) failures.push(label + ': the banner is not below the transport');
            if (!now.button) failures.push(label + ': Re-render now is not the target under its own centre');
            if (now.gap < 0) failures.push(label + ': the banner reaches ' + (-now.gap).toFixed(1) + ' px into the row below');
            if (place === 'top' && Math.abs(now.top) > 2) failures.push(label + ': the page left the top (scrollY ' + now.top + ')');
          }
        }
        if ((await disk(id)) !== saved) failures.push(view.name + ' ' + place + ' ' + id + ': two taps left the saved track at ' + (await disk(id)) + ', expected ' + saved);
        const ops = (await journal()).slice(logged).map((entry) => entry.kind);
        if (JSON.stringify(ops) !== JSON.stringify(['track_update', 'track_update'])) failures.push(view.name + ' ' + place + ' ' + id + ': two taps saved ' + JSON.stringify(ops));
      }
    }
    // A failed save shows the error line above the workspace. The strip must stay under the finger, the error must be
    // on screen, and a second tap on the same spot retries the save instead of hitting another control.
    // Stand-in for a server error: the page's fetch answers 500 to the next track update.
    {
      const failSel = '#mixer-view .mixer-rail button.tog.mute[title="Mute keys"]';
      // On a phone the Mixer is scrolled deep enough that its own top is above the viewport while M is on screen.
      await evaluate('(() => { const b = document.querySelector(' + JSON.stringify(failSel) + '); window.scrollTo(0, ' +
        (phone ? 'b.getBoundingClientRect().top + scrollY - ' + (view.noFocus ? '380' : '300') : '0') + '); })()');
      await settle();
      const start = await look(failSel);
      const panelInView = await evaluate("document.querySelector('#mixer-view').getBoundingClientRect().top >= 0");
      const saved = await disk('keys');
      await evaluate('(() => { const real = window.fetch; window.__tapFail = false; window.fetch = function (url, init) {' +
        ' if (!window.__tapFail && String(url).includes("/api/track/update")) { window.__tapFail = true; return Promise.resolve(new Response(JSON.stringify({ error: "Synthetic save failure" }), { status: 500, headers: { "content-type": "application/json" } })); }' +
        ' return real.apply(this, arguments); }; })()');
      await press(start.x, start.y);
      await sleep(600);
      const failedLook = await look(failSel);
      if (Math.abs(failedLook.top - start.top) > 2) failures.push(view.name + ' failed save: control moved from ' + start.top.toFixed(1) + ' to ' + failedLook.top.toFixed(1) + ' px in the viewport');
      const shown = await evaluate("(() => { const a = document.querySelector('#alert'); const box = a.getBoundingClientRect(); return a.hidden ? null : { text: a.textContent, top: box.top, bottom: box.bottom }; })()");
      if (!shown || !shown.text.includes('500')) failures.push(view.name + ' failed save: the error is not shown (' + JSON.stringify(shown) + ')');
      else if (panelInView && (shown.bottom <= 0 || shown.top >= view.metrics.height)) failures.push(view.name + ' failed save: the error is outside the viewport (' + shown.top.toFixed(1) + ')');
      if (!(await hit(start.x, start.y, failSel))) failures.push(view.name + ' failed save: the tapped spot no longer holds M');
      const after = await look(failSel);
      if (after.pressed !== start.pressed) failures.push(view.name + ' failed save: M reads ' + after.pressed + ', expected ' + start.pressed);
      if ((await disk('keys')) !== saved) failures.push(view.name + ' failed save: the song changed on disk');
      await press(start.x, start.y);
      await sleep(1500);
      const retried = await look(failSel);
      if (Math.abs(retried.top - start.top) > 2) failures.push(view.name + ' retry tap: control moved from ' + start.top.toFixed(1) + ' to ' + retried.top.toFixed(1) + ' px in the viewport');
      if (retried.pressed !== (start.pressed === 'true' ? 'false' : 'true')) failures.push(view.name + ' retry tap: M reads ' + retried.pressed);
      if ((await disk('keys')) === saved) failures.push(view.name + ' retry tap: the retry did not save');
    }

    if (noFocus) {
      await page('Page.removeScriptToEvaluateOnNewDocument', noFocus);
      continue;
    }

    // Keyboard: Space toggles M twice without losing focus, with the focus ring kept; Tab then moves on to S.
    const mute = '#mixer-view .mixer-rail button.tog.mute[title="Mute keys"]';
    await evaluate('document.querySelector(' + JSON.stringify(mute) + ').focus()');
    const saved = await disk('keys');
    for (const round of [1, 2]) {
      const before = await look(mute);
      await watch(mute);
      await key('Space', ' ', 32);
      moved(view.name + ' keyboard Space ' + round, await tops(), before.top);
      const after = await look(mute);
      if (!after.focused || !after.ring) failures.push(view.name + ' keyboard Space ' + round + ': focus ' + after.focused + ', ring ' + after.ring);
      if (after.pressed === before.pressed) failures.push(view.name + ' keyboard Space ' + round + ': M did not toggle');
    }
    if ((await disk('keys')) !== saved) failures.push(view.name + ' keyboard: the saved track changed to ' + (await disk('keys')));
    await key('Tab', 'Tab', 9);
    if (!(await evaluate('document.activeElement && document.activeElement.title === "Solo keys"'))) failures.push(view.name + ' keyboard: Tab after M did not reach Solo keys');

    // A flips its own label (Show/Hide automation lane) and rebuilds the Mixer; focus stays on it both ways.
    const auto = '#mixer-view .mixer-rail section[aria-label="keys channel strip"] button.tog.auto';
    await evaluate('document.querySelector(' + JSON.stringify(auto) + ').focus()');
    for (const round of [1, 2]) {
      await key('Space', ' ', 32);
      await sleep(300);
      const after = await look(auto);
      if (!after.focused || after.pressed !== (round === 1 ? 'true' : 'false')) failures.push(view.name + ' keyboard A ' + round + ': focus ' + after.focused + ', pressed ' + after.pressed);
    }

    // An intended send edit still saves, and its slider keeps focus for the next step.
    const roomSend = '#mixer-view .mixer-rail input[aria-label="keys send to room in decibels"]';
    await evaluate('document.querySelector(' + JSON.stringify(roomSend) + ').focus()');
    const room = JSON.parse(await disk('keys')).sends.room;
    for (const [code, step, want] of [['ArrowRight', 'ArrowRight', room + 0.5], ['ArrowLeft', 'ArrowLeft', room]]) {
      await key(code, step, code === 'ArrowRight' ? 39 : 37);
      await sleep(1500);
      const sends = JSON.parse(await disk('keys')).sends;
      if (sends.room !== want) failures.push(view.name + ' send ' + step + ': saved room send ' + sends.room + ', expected ' + want);
      const after = await look(roomSend);
      if (!after.focused || Number(after.value) !== want) failures.push(view.name + ' send ' + step + ': focus ' + after.focused + ', slider ' + after.value);
    }

    // Undo steps back through the send edits one at a time, with the Mixer open.
    for (const want of [room + 0.5, room]) {
      await evaluate("document.querySelector('#session-undo').click()");
      await sleep(2500);
      const sends = JSON.parse(await disk('keys')).sends;
      if (sends.room !== want) failures.push(view.name + ' undo: saved room send ' + sends.room + ', expected ' + want);
    }
  }

  // A rebuild never hands focus to another track's control. Stand-ins for paths outside the Mixer: the selection moves
  // to bass while the detail panel's M (drums) has focus, and an agent removes drums while the strip M of keys has
  // focus and the Mixer re-reads the song. Space afterwards may only toggle the track that had focus.
  const named = () => evaluate("(() => { const el = document.activeElement; return el && el !== document.body ? (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent.trim()) : ''; })()");
  const tracks = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8')).tracks;
  const muted = async () => Object.fromEntries(Object.entries(await tracks()).map(([id, item]) => [id, item.mute]));
  await page('Emulation.setDeviceMetricsOverride', views[1].metrics);
  await page('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await until("document.querySelector('#play:enabled') && import('/state.js').then((s) => Boolean(s.state.song && s.state.render))");
  await until("(document.querySelector('#view-mixer').click(), Boolean(document.querySelector('#mixer-view .detail-quick button.tog.mute')))");
  await sleep(500);
  for (const [label, focus, change, owner] of [
    ['selection moved', '#mixer-view .detail-quick button.tog.mute[title="Mute drums"]',
      "Promise.all([import('/state.js'), import('/hooks.js')]).then(([s, h]) => { s.state.selected = 'bass'; h.hooks.renderMixer(); })", 'drums'],
    ['track removed', '#mixer-view .mixer-rail button.tog.mute[title="Mute keys"]',
      "fetch('/api/track/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'demo', track: 'drums' }) })" +
      ".then(() => Promise.all([import('/state.js'), import('/hooks.js'), fetch('/api/song?id=demo&fresh=1').then((r) => r.json())]))" +
      ".then(([s, h, fresh]) => { s.state.song = fresh; s.syncMix(); h.hooks.renderAll(); })", 'keys'],
  ]) {
    await evaluate('document.querySelector(' + JSON.stringify(focus) + ').focus()');
    if (!(await named()).includes(owner)) failures.push(label + ': could not focus ' + focus);
    const before = await muted();
    await evaluate(change);
    await sleep(500);
    const now = await named();
    if (now && !now.includes(owner)) failures.push(label + ': focus moved from ' + owner + ' to ' + now);
    if (label === 'track removed' && !now.includes(owner)) failures.push(label + ': the M of ' + owner + ' lost focus although it is still there');
    await key('Space', ' ', 32);
    await sleep(1500);
    const after = await muted();
    for (const id of Object.keys(after)) {
      if (id !== owner && after[id] !== before[id]) failures.push(label + ': Space changed the mute of ' + id + ', not ' + owner);
    }
  }
  // Two same-state inserts on one track: the rebuild cannot tell their ON/OFF buttons apart, so focus falls to body.
  // A rejected bypass must still leave the tapped button under the pointer and the retry on the same spot must save.
  await page('Emulation.setDeviceMetricsOverride', views[1].metrics);
  await page('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 });
  const fxSchema = JSON.parse(await evaluate("fetch('/api/fx/schema').then((r) => r.json()).then((j) => JSON.stringify(j))"));
  const fxName = fxSchema[0] && fxSchema[0].fx;
  if (!fxName) failures.push('inserts: no effect in the schema');
  else {
    const setFx = await evaluate('fetch("/api/track/fx", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "demo", track: "keys", fx: [{ fx: ' + JSON.stringify(fxName) + ' }, { fx: ' + JSON.stringify(fxName) + ' }] }) }).then((r) => r.status)');
    if (setFx >= 300) failures.push('inserts: could not set the effect chain (' + setFx + ')');
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    await until("document.querySelector('#play:enabled') && import('/state.js').then((s) => Boolean(s.state.song && s.state.render))");
    await until("(document.querySelector('#view-mixer').click(), Boolean(document.querySelector('#mixer-view .mixer-rail button.strip-name[title=\"Select keys\"]')))");
    await evaluate("document.querySelector('#mixer-view .mixer-rail button.strip-name[title=\"Select keys\"]').click()");
    await until("document.querySelectorAll('#mixer-view .detail .ins-row button.tog.ins-state').length === 2");
    await sleep(500);
    const insSel = '#mixer-view .detail .ins-row button.tog.ins-state';
    const ins = () => evaluate("(() => { const list = Array.from(document.querySelectorAll('#mixer-view .detail .ins-row button.tog.ins-state')); return list.map((b) => ({ top: b.getBoundingClientRect().top, pressed: b.getAttribute('aria-pressed'), title: b.title })); })()");
    const insDisk = () => evaluate("fetch('/api/song?id=demo&fresh=1').then((r) => r.json()).then((j) => JSON.stringify((j.song.tracks.keys.fx || []).map((s) => !s.bypass)))");
    const pressDesktop = async (x, y) => {
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await page('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };
    const start = await look(insSel);
    const listed = await ins();
    if (listed.length !== 2 || listed[0].title !== listed[1].title) failures.push('inserts: expected two same-state inserts, saw ' + JSON.stringify(listed.map((b) => b.title)));
    const saved = await insDisk();
    await evaluate('(() => { const real = window.fetch; window.__fxFail = false; window.fetch = function (url, init) {' +
      ' if (!window.__fxFail && String(url).includes("/api/track/fx")) { window.__fxFail = true; return Promise.resolve(new Response(JSON.stringify({ error: "Synthetic save failure" }), { status: 500, headers: { "content-type": "application/json" } })); }' +
      ' return real.apply(this, arguments); }; })()');
    await pressDesktop(start.x, start.y);
    await sleep(600);
    const failed = await look(insSel);
    if (Math.abs(failed.top - start.top) > 2) failures.push('inserts failed bypass: first ON moved from ' + start.top.toFixed(1) + ' to ' + failed.top.toFixed(1) + ' px in the viewport');
    if (!(await hit(start.x, start.y, insSel))) failures.push('inserts failed bypass: the tapped spot no longer holds the first ON');
    if (failed.pressed !== start.pressed) failures.push('inserts failed bypass: first ON reads ' + failed.pressed + ', expected ' + start.pressed);
    if ((await insDisk()) !== saved) failures.push('inserts failed bypass: the effect chain changed on disk');
    const errorShown = await evaluate("(() => { const a = document.querySelector('#alert'); const b = a.getBoundingClientRect(); return a.hidden ? null : { text: a.textContent, top: b.top, bottom: b.bottom }; })()");
    if (!errorShown || !errorShown.text.includes('500') || errorShown.top < 0 || errorShown.bottom > views[1].metrics.height) failures.push('inserts failed bypass: the error is not shown in the viewport (' + JSON.stringify(errorShown) + ')');
    await pressDesktop(start.x, start.y);
    await sleep(1500);
    if ((await insDisk()) !== JSON.stringify([false, true])) failures.push('inserts retry: saved effect chain ' + (await insDisk()) + ', expected [false,true]');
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
console.log('PASS: Mixer taps keep the control in place and edit only what was tapped');
