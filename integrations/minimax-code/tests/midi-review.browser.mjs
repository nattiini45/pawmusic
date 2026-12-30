// Run explicitly with Node 22+ and Chrome or Edge: node tests/midi-review.browser.mjs
// A real dashboard and a real MCP agent: a refused overlapping MIDI save opens the review below the roll.
// Checks the two choices fit their panel and viewport at 1440, 390, 375 and 360 px with every scope
// (short, two-digit bars, many nonadjacent bars, whole part), can be hit and tapped, survive zoom and a
// reload, and that opening a review does not reload the song under the musician. Synthetic MIDI only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const ROW = (beat) => ({ beat, dur: 3.9, pitch: 69, vel: 100, ch: 0, track: 0 });
const SCENARIOS = {
  concise: { bars: 8, notes: 8, agentBeats: [0, 8, 16], select: [0, 8, 16], key: 'ArrowDown', expect: /^Keep the agent's bars 1, 3 and 5 \| Keep my bars 1, 3 and 5$/ },
  double: { bars: 12, notes: 12, agentBeats: [0, 36, 40], select: [0, 36, 40], key: 'ArrowDown', expect: /^Keep the agent's bars 1, 10 and 11 \| Keep my bars 1, 10 and 11$/ },
  many: { bars: 16, notes: 16, agentBeats: [0, 12, 24, 36, 48], select: [0, 12, 24, 36, 48], key: 'ArrowDown', zoomFit: true, expect: /^Keep the agent's 5 bars \| Keep my 5 bars$/ },
  whole: { bars: 8, notes: 8, agentBeats: [0], select: [8], key: 'ArrowUp', dropBlobs: true, expect: /^Keep the agent's whole part \| Keep my whole part$/ },
};
const VIEWPORTS = [
  { name: 'desktop-1440', width: 1440, height: 900, dpr: 1, mobile: false, touch: false, desktop: true },
  { name: 'phone-390', width: 390, height: 844, dpr: 2, mobile: true, touch: true },
  { name: 'phone-375', width: 375, height: 812, dpr: 2, mobile: true, touch: true },
  { name: 'phone-360', width: 360, height: 800, dpr: 2, mobile: true, touch: true },
];

const tmp = await tempDir('paw-midi-review-');
let browser;
let mcp;
try {
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--no-sandbox', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const exceptions = [];
  let buffer = ''; let next = 0;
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
      clearTimeout(timeout); pending.delete(id);
      if (item.error) reject(new Error(item.error.message)); else resolve(item.result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const openPage = async (vp) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    await page('Runtime.enable'); await page('Page.enable');
    await page('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: vp.dpr, mobile: vp.mobile });
    if (vp.touch) await page('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    const evaluate = async (expression) => {
      const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      return res.result.value;
    };
    const until = async (expression, label, tries = 200) => {
      for (let i = 0; i < tries; i++) { if (await evaluate(expression).catch(() => false)) return true; await sleep(50); }
      throw new Error(label + ' timed out. ' + JSON.stringify(exceptions.slice(-2)));
    };
    const mouse = async (type, x, y, extra = {}) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse', ...extra });
    const clickAt = async (x, y, extra = {}) => { await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await mouse('mousePressed', x, y, extra); await mouse('mouseReleased', x, y, extra); };
    const tapAt = async (x, y) => page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }).then(() => page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }));
    const key = async (name) => {
      const code = { ArrowDown: 40, ArrowUp: 38, ArrowRight: 39, ArrowLeft: 37 }[name];
      await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
      await page('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
    };
    return { page, evaluate, until, clickAt, tapAt, key, targetId };
  };
  const measure = (tab) => tab.evaluate(`(() => {
    const r = document.getElementById('midi-review'); const saved = document.getElementById('keep-saved'); const mine = document.getElementById('keep-mine');
    const panel = r.closest('.panel') || r.parentElement;
    const box = (el) => { const b = el.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height }; };
    const hit = (el) => { const b = el.getBoundingClientRect(); const x = b.left + b.width / 2, y = b.top + b.height / 2; const inside = x >= 0 && x <= innerWidth && y >= 0 && y <= innerHeight; const at = inside ? document.elementFromPoint(x, y) : null; return { x, y, inside, onButton: Boolean(at && (at === el || el.contains(at))) }; };
    return { hidden: r.hidden, vw: innerWidth, vh: innerHeight, docScrollW: document.documentElement.scrollWidth, bodyScrollW: document.body.scrollWidth,
      panel: box(panel), panelScrollW: panel.scrollWidth, panelClientW: panel.clientWidth, review: box(r), reviewScrollW: r.scrollWidth, reviewClientW: r.clientWidth,
      saved: { text: saved.textContent, box: box(saved), clipped: saved.scrollWidth > saved.clientWidth + 1, hit: hit(saved) },
      mine: { text: mine.textContent, box: box(mine), clipped: mine.scrollWidth > mine.clientWidth + 1, hit: hit(mine) },
      outsidePanel: [saved, mine].filter((el) => { const b = el.getBoundingClientRect(); const p = panel.getBoundingClientRect(); return b.left < p.left - 0.5 || b.right > p.right + 0.5 || b.top < p.top - 0.5 || b.bottom > p.bottom + 0.5; }).map((el) => el.id),
      outsideViewport: [saved, mine].filter((el) => { const b = el.getBoundingClientRect(); return b.left < -0.5 || b.right > innerWidth + 0.5 || b.top < -0.5 || b.bottom > innerHeight + 0.5; }).map((el) => el.id),
      text: r.textContent };
  })()`);
  const checkLayout = (m, label) => {
    assert.equal(m.hidden, false, label + ': the review is shown');
    assert.ok(m.docScrollW <= m.vw, label + ': no horizontal page overflow (' + m.docScrollW + ' > ' + m.vw + ')');
    assert.ok(m.panelScrollW <= m.panelClientW, label + ': the panel does not scroll sideways (' + m.panelScrollW + ' > ' + m.panelClientW + ')');
    assert.deepEqual(m.outsidePanel, [], label + ': every choice stays inside its panel');
    assert.deepEqual(m.outsideViewport, [], label + ': every choice stays inside the viewport');
    for (const [name, b] of [['keep-saved', m.saved], ['keep-mine', m.mine]]) {
      assert.equal(b.clipped, false, label + ': ' + name + ' label is not clipped');
      assert.equal(b.hit.inside, true, label + ': ' + name + ' centre is in the viewport');
      assert.equal(b.hit.onButton, true, label + ': ' + name + ' centre hits the button');
      assert.ok(b.box.h >= 34, label + ': ' + name + ' is at least 34 px tall (touch reach), got ' + b.box.h);
      assert.ok(b.box.w > 60 && b.box.w <= m.vw, label + ': ' + name + ' has a real width');
    }
  };

  for (const [name, sc] of Object.entries(SCENARIOS)) {
    for (const vp of VIEWPORTS) {
      const label = sc.name = name + ' ' + vp.name;
      const work = join(tmp, 'run-' + name + '-' + vp.name);
      const dir = join(work, 'song');
      await makeSong({ python: findPython(), root: dir, bars: sc.bars, tracks: [
        { id: 'bass', notes: [{ beat: 0, dur: 4, pitch: 36, vel: 100, ch: 0, track: 0 }] },
        { id: 'tgt', notes: Array.from({ length: sc.notes }, (_, i) => ROW(i * 4)) }] });
      const studio = await startStudio({ dataDir: join(work, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python: findPython() });
      mcp = startMcp({ mcpData: studio.dataDir });
      await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'review-test', version: '1' } });
      const agent = async (action, args) => {
        const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } });
        assert.equal(res.result.isError, false, res.result.content[0].text);
        return JSON.parse(res.result.content[0].text);
      };
      let tab;
      try {
        tab = await openPage(vp);
        await tab.page('Page.navigate', { url: studio.base + '/dashboard' });
        await tab.until("document.querySelectorAll('.lane canvas').length >= 2 && document.querySelector('#song-line')?.textContent.includes('BPM')", label + ' load');
        await sleep(600);
        await tab.evaluate("(() => { const s = document.getElementById('midi-track'); s.value = 'tgt'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
        await tab.until(`import('/midi.js').then((m) => m.roll.getNotes().length === ${sc.notes})`, label + ' track');
        if (sc.zoomFit) { const [x, y] = await tab.evaluate("(() => { const r = document.getElementById('roll-zoom-fit').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()"); if (vp.touch) await tab.tapAt(x, y); else await tab.clickAt(x, y); await sleep(350); }
        await tab.evaluate("document.querySelector('.roll-head').scrollIntoView({ block: 'start', behavior: 'instant' })");
        const at = (beat) => tab.evaluate(`(async () => { const M = await import('/midi.js'); const c = document.getElementById('roll'); const r = c.getBoundingClientRect();
          const ps = M.roll.getNotes().map((n) => n.pitch); let low = Math.min(...ps) - 3, high = Math.max(...ps) + 3; if (high - low < 23) { const pad = Math.ceil((24 - (high - low)) / 2); low -= pad; high += pad; }
          const rows = high - low + 1; const z = M.roll.getZoom(); return [r.x + (${beat} - z.scrollBeat) * z.pxPerBeat + Math.min(6, z.pxPerBeat / 2), r.y + (high - 69 + 0.5) * (c.clientHeight / rows)]; })()`);
        for (const [i, beat] of sc.select.entries()) {
          const [x, y] = await at(beat);
          await tab.clickAt(x, y, i ? { modifiers: 8 } : {});
          await sleep(200);
        }
        const read = await agent('get.midi', { id: 'demo', track: 'tgt' });
        assert.equal((await tab.evaluate("import('/midi.js').then((m) => m.roll.getSelected ? m.roll.getSelected().length : 0)")).toString(), String(sc.select.length), label + ': notes selected');
        const raised = new Set(sc.agentBeats);
        await agent('midi', { id: 'demo', track: 'tgt', notes: read.to_json.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: raised.has(n.start_beat) ? n.pitch + 1 : n.pitch, vel: n.velocity, ch: n.channel })), cc: read.to_json.cc, wheel: read.to_json.wheel, ticks_per_beat: read.to_json.ticks_per_beat, base: read.file_sha });
        if (sc.dropBlobs) await rm(join(dir, '.paw_cache', 'undo', 'blobs'), { recursive: true, force: true });
        await sleep(40);
        await tab.evaluate("document.getElementById('roll').focus()");
        await tab.key(sc.key);
        await tab.until("!document.getElementById('midi-review').hidden", label + ' review');
        await sleep(450);
        // Watch for 3.5 s: at least one journal poll runs; an open review must not reload the song or jump the page.
        await tab.evaluate(`(() => { window.__reviewWatch = { status: [], scroll: [], hidden: [] };
          const st = document.getElementById('status'); const rev = document.getElementById('midi-review');
          new MutationObserver(() => window.__reviewWatch.status.push(st.textContent)).observe(st, { childList: true, characterData: true, subtree: true });
          window.__reviewWatch.scroll.push(Math.round(scrollY));
          window.addEventListener('scroll', () => window.__reviewWatch.scroll.push(Math.round(scrollY)));
          new MutationObserver(() => window.__reviewWatch.hidden.push(rev.hidden)).observe(rev, { attributeFilter: ['hidden'] });
          rev.scrollIntoView({ block: 'center', behavior: 'instant' });
          window.__reviewWatch.scroll.push('framed:' + Math.round(scrollY)); })()`);
        await sleep(3500);
        const watch = await tab.evaluate('window.__reviewWatch');
        assert.ok(!watch.status.some((s) => /Loading the song|Reloading/.test(s)), label + ': the journal poll did not reload the song under the review: ' + JSON.stringify(watch.status));
        assert.ok(!watch.hidden.includes(true), label + ': the review stayed on screen for the whole poll: ' + JSON.stringify(watch.hidden));
        const framedY = watch.scroll.find((v) => typeof v === 'string');
        assert.ok(framedY && watch.scroll.slice(watch.scroll.indexOf(framedY) + 1).every((y) => Math.abs(y - Number(framedY.split(':')[1])) <= 2), label + ': the page did not jump while the review stayed open: ' + JSON.stringify(watch.scroll));
        const m1 = await measure(tab);
        assert.match(m1.saved.text + ' | ' + m1.mine.text, sc.expect, label + ': labels keep the full scope');
        checkLayout(m1, label);
        if (vp.desktop) {
          // Roll zoom in and back out: the review below the roll keeps both choices in reach.
          for (let i = 0; i < 2; i++) { const [x, y] = await tab.evaluate("(() => { const r = document.getElementById('roll-zoom-in').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()"); await tab.clickAt(x, y); await sleep(150); }
          await tab.evaluate("document.getElementById('midi-review').scrollIntoView({ block: 'center', behavior: 'instant' })"); await sleep(150);
          checkLayout(await measure(tab), label + ' zoomed in');
          const [fx, fy] = await tab.evaluate("(() => { const r = document.getElementById('roll-zoom-fit').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()"); await tab.clickAt(fx, fy); await sleep(200);
          await tab.evaluate("document.getElementById('midi-review').scrollIntoView({ block: 'center', behavior: 'instant' })"); await sleep(150);
          checkLayout(await measure(tab), label + ' fit');
        }
        // A real browser reload brings the same review back, track and choices intact.
        await tab.page('Page.reload');
        await tab.until("document.querySelectorAll('.lane canvas').length >= 2", label + ' reload');
        await tab.until("!document.getElementById('midi-review').hidden", label + ' review back after reload', 200).catch(() => {});
        await tab.evaluate("document.getElementById('midi-review')?.scrollIntoView({ block: 'center', behavior: 'instant' })"); await sleep(300);
        const m2 = await measure(tab);
        assert.match(m2.saved.text + ' | ' + m2.mine.text, sc.expect, label + ': labels after reload');
        checkLayout(m2, label + ' after reload');
        // Keep saved at the measured centre: real touch on the phone viewports, a mouse click on desktop.
        const centre = m2.saved.hit;
        if (vp.touch) await tab.tapAt(centre.x, centre.y); else await tab.clickAt(centre.x, centre.y);
        await tab.until("document.getElementById('midi-review').hidden", label + ' Keep saved closes the review');
        console.log('ok ' + label + ': ' + m2.saved.text + ' | ' + m2.mine.text + ' (' + m2.saved.box.w.toFixed(0) + ' / ' + m2.mine.box.w.toFixed(0) + ' px wide, ' + m2.saved.box.h.toFixed(0) + ' / ' + m2.mine.box.h.toFixed(0) + ' px tall)');
      } finally {
        if (tab) await send('Target.closeTarget', { targetId: tab.targetId }).catch(() => {});
        mcp?.close?.(); mcp = null;
        await studio.close();
        await rm(work, { recursive: true, force: true });
      }
    }
  }
  assert.deepEqual(exceptions.map((e) => e.exception?.description || e.text), [], 'the pages threw no exceptions');
  console.log('PASS MIDI review choices fit and stay reachable at 1440, 390, 375 and 360 px, across scopes, zoom and reload');
} finally {
  mcp?.close?.();
  browser?.kill();
  await sleep(300);
  await cleanup(tmp).catch(() => {});
}
