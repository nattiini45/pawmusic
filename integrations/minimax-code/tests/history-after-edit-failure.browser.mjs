// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/history-after-edit-failure.browser.mjs
// A rejected inline Arrangement Mute rolls back and keeps its specific note, but it must not lock the rest of the
// Studio's history: header Undo/Redo, Compare versions, snapshot Save and Branch still work after that control error
// has settled. A save that is still pending when Undo is clicked must fail without undoing the earlier edit, say why
// it stopped, and then allow Undo once the rolled-back control error has settled. Rejections are injected with the
// DevTools Fetch domain; everything else is the real Studio on synthetic MIDI with an isolated profile.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const notes = (pitch) => Array.from({ length: 8 }, (_, i) => ({ beat: i * 2, dur: 1, pitch, vel: 100, ch: 0, track: 0 }));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });

async function runCase(kind) {
  const tmp = await tempDir('paw-history-lock-');
  const dir = join(tmp, 'song');
  let studio;
  let browser;
  let closing = false;
  const failures = [];
  const check = (ok, message, detail) => { if (!ok) failures.push(message + (detail ? ' ' + JSON.stringify(detail) : '')); };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  try {
    await makeSong({ python: findPython(), root: dir, name: 'History Lock', bpm: 100, bars: 4, tracks: [
      { id: 'drums', engine: synth('kit'), notes: notes(36).map((n) => ({ ...n, ch: 9 })) },
      { id: 'bass', engine: synth('sub_bass'), notes: notes(36) },
      { id: 'keys', engine: synth('pluck'), notes: notes(60) },
    ] });
    studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
    browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking',
      '--disable-extensions', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const pending = new Map();
    const exceptions = [];
    const plan = [];
    const held = [];
    let buffer = '';
    let next = 0;
    let send;
    let closedError = null;
    const pipeFailed = (error) => {
      if (closedError) return;
      closedError = error;
      for (const entry of [...pending.values()]) entry.reject(new Error(error.message + ' while waiting for ' + entry.method));
    };
    browser.on('error', (error) => pipeFailed(new Error('Chrome could not start: ' + error.message)));
    browser.on('exit', (code, signal) => { if (!closing) pipeFailed(new Error('Chrome exited early (' + (signal || 'code ' + code) + ')')); });
    browser.stdio[3].on('error', (error) => pipeFailed(new Error('Chrome DevTools input closed: ' + error.message)));
    browser.stdio[4].on('error', (error) => pipeFailed(new Error('Chrome DevTools output closed: ' + error.message)));
    browser.stdio[4].setEncoding('utf8').on('data', (data) => {
      const lines = (buffer + data).split('\0');
      buffer = lines.pop();
      for (const line of lines) {
        const item = JSON.parse(line);
        if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails);
        if (item.method === 'Fetch.requestPaused') {
          const action = plan.shift() || 'pass';
          const request = { requestId: item.params.requestId, sessionId: item.sessionId };
          if (action === 'hold') held.push(request);
          else void answer(request, action);
        }
        pending.get(item.id)?.resolve(item);
      }
    });
    send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      if (closedError) { reject(new Error(closedError.message + ' before ' + method)); return; }
      const id = ++next;
      const entry = { method, reject: (error) => { clearTimeout(timeout); pending.delete(id); reject(error); }, resolve: null };
      const timeout = setTimeout(() => entry.reject(new Error('Timeout ' + method)), 20000);
      entry.resolve = (item) => {
        clearTimeout(timeout);
        pending.delete(id);
        if (item.error) reject(new Error(item.error.message));
        else resolve(item.result);
      };
      pending.set(id, entry);
      try {
        browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      } catch (error) {
        entry.reject(new Error('Chrome DevTools pipe could not be written: ' + error.message));
      }
    });
    const answer = ({ requestId, sessionId }, action) => action === 'fail'
      ? send('Fetch.fulfillRequest', { requestId, responseCode: 500, responseHeaders: [{ name: 'content-type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify({ error: 'Injected save failure' })).toString('base64') }, sessionId).catch(() => {})
      : send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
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
    async function until(expression, ms = 20000) {
      for (let i = 0; i < Math.ceil(ms / 100); i++) {
        if (await evaluate(expression)) return true;
        await sleep(100);
      }
      return false;
    }
    const idle = async () => {
      await until('window.__paw && window.__paw.inflight === 0', 10000);
      await sleep(350);
      await evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
    };
    async function click(selector) {
      const pt = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; let b = el.getBoundingClientRect(); if (b.top < 0 || b.bottom > innerHeight || b.left < 0 || b.right > innerWidth) { el.scrollIntoView({ block: 'center', inline: 'center' }); b = el.getBoundingClientRect(); } return { x: b.x + b.width / 2, y: b.y + b.height / 2, disabled: Boolean(el.disabled), visible: b.width > 0 && b.height > 0 }; })()`);
      if (!pt || !pt.visible || pt.disabled) throw new Error('Cannot click ' + selector + ': ' + JSON.stringify(pt));
      await evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
      await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      await sleep(120);
    }
    const ui = () => evaluate(`(() => ({
      alertHidden: document.querySelector('#alert').hidden,
      alert: document.querySelector('#alert').textContent,
      status: document.querySelector('#status').textContent,
      confirmOpen: Boolean(document.querySelector('#confirm-dialog')?.open),
      snapshotDialogOpen: Boolean(document.querySelector('#snapshot-dialog')?.open),
      undoDisabled: document.querySelector('#session-undo')?.disabled,
      redoDisabled: document.querySelector('#session-redo')?.disabled,
      keysNote: document.querySelector('#timeline [aria-label="Mute keys"]')?.closest('.track')?.querySelector('.track-fail')?.textContent ?? null,
      keysPressed: document.querySelector('#timeline [aria-label="Mute keys"]')?.getAttribute('aria-pressed'),
      drumsPressed: document.querySelector('#timeline [aria-label="Mute drums"]')?.getAttribute('aria-pressed')
    }))()`);
    const saved = async () => (await get(studio.base, '/api/song?id=demo&fresh=1')).data.song.tracks;
    const counts = () => evaluate('window.__paw ? window.__paw.counts : {}');

    await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await page('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 });
    await page('Fetch.enable', { patterns: [{ urlPattern: '*/api/track/update*' }] });
    await page('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.__paw = { inflight: 0, counts: {} };
      const f = window.fetch;
      window.fetch = async (...a) => {
        const url = String(a[0] && a[0].url || a[0]);
        let path = url;
        try { const parsed = new URL(url, location.href); path = parsed.pathname; } catch {}
        const watched = /\\/api\\/(track|song|undo|redo|snapshot)/.test(path);
        if (watched) window.__paw.inflight += 1;
        try { return await f(...a); } finally {
          if (watched) { window.__paw.inflight -= 1; window.__paw.counts[path] = (window.__paw.counts[path] || 0) + 1; }
        }
      };
    ` });
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    await until("document.querySelector('#timeline [aria-label=\"Mute keys\"]') && document.querySelector('#song-line').textContent.includes('BPM')");
    await idle();

    const show = async (track) => {
      await evaluate(`(() => { const el = document.querySelector(${JSON.stringify('#timeline [aria-label="Mute ' + track + '"]')}); if (!el) return; const top = el.getBoundingClientRect().top + scrollY; window.scrollTo(0, top - Math.min(Math.round(innerHeight * 0.5), top - 40)); })()`);
      await idle();
    };
    const mute = async (track, action) => {
      await show(track);
      if (action) plan.push(action);
      const pt = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify('#timeline [aria-label="Mute ' + track + '"]')}); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
      await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      await sleep(120);
    };
    const saveSnapshot = async (name) => {
      await click('#snapshot');
      const opened = await until('Boolean(document.querySelector("#confirm-dialog")?.open)', 4000);
      if (!opened) return false;
      await evaluate(`(() => { const input = document.querySelector('#confirm-input'); input.value = ${JSON.stringify(name)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await click('#confirm-ok');
      await until("!document.querySelector('#confirm-dialog')?.open && window.__paw.inflight === 0 && !document.querySelector('#snapshot').disabled", 30000);
      await idle();
      return true;
    };

    if (kind === 'settled') {
      check(await saveSnapshot('Baseline before rejection'), 'baseline snapshot saves through the UI');
      const baselineHead = git('rev-parse', '--short', 'HEAD');
      await mute('keys', 'fail');
      await idle();
      let now = await ui();
      let tracks = await saved();
      check(now.keysNote === 'Mute failed', 'rejected inline Mute shows its specific note', now);
      check(now.keysPressed === 'false' && tracks.keys.mute === false, 'rejected inline Mute rolls back', { now, tracks });
      check(now.alertHidden && now.alert === '', 'rejected inline Mute does not show the global alert', now);

      await mute('drums', 'pass');
      await idle();
      now = await ui();
      tracks = await saved();
      check(tracks.drums.mute === true, 'unrelated successful edit saves', tracks);
      check(now.keysNote === 'Mute failed', 'inline note stays visible after an unrelated successful edit', now);

      const undoBefore = (await counts())['/api/undo'] || 0;
      await click('#session-undo');
      await idle();
      await until(`/Undid:/.test(document.querySelector('#status').textContent)`, 5000);
      now = await ui();
      tracks = await saved();
      check(((await counts())['/api/undo'] || 0) === undoBefore + 1, 'header Undo reaches the server after a settled rolled-back inline error');
      check(tracks.drums.mute === false, 'header Undo reverses the unrelated edit', { now, tracks });
      check(/Undid:/.test(now.status), 'header Undo reports what it undid', now);
      check(now.keysNote === 'Mute failed', 'header Undo keeps the specific inline note', now);

      const redoBefore = (await counts())['/api/redo'] || 0;
      await click('#session-redo');
      await idle();
      await until(`/Redid:/.test(document.querySelector('#status').textContent)`, 5000);
      now = await ui();
      tracks = await saved();
      check(((await counts())['/api/redo'] || 0) === redoBefore + 1, 'header Redo reaches the server');
      check(tracks.drums.mute === true, 'header Redo reapplies the edit', { now, tracks });
      check(/Redid:/.test(now.status), 'header Redo reports what it redid', now);

      await click('#snapshot-open');
      await sleep(500);
      await idle();
      now = await ui();
      check(now.snapshotDialogOpen, 'Compare versions opens after a settled rolled-back inline error', now);
      if (now.snapshotDialogOpen) {
        await evaluate("document.querySelector('#snapshot-dialog')?.close()");
        await sleep(150);
      }

      const headBefore = git('rev-parse', '--short', 'HEAD');
      check(await saveSnapshot('After unrelated edit'), 'snapshot Save dialog completes even with a settled inline note');
      await sleep(400);
      await idle();
      const headAfter = git('rev-parse', '--short', 'HEAD');
      now = await ui();
      check(headAfter !== headBefore, 'snapshot Save commits a new snapshot', { headBefore, headAfter, now });
      check(/Saved /.test(now.status), 'snapshot Save reports the saved commit', now);

      await click('#snapshot-open');
      await sleep(500);
      await idle();
      now = await ui();
      check(now.snapshotDialogOpen, 'Compare versions opens after the saved snapshot', now);
      if (now.snapshotDialogOpen) {
        if (!(await evaluate("document.querySelector('#snapshot-dialog details')?.open"))) {
          await click('#snapshot-dialog details > summary');
          await sleep(200);
        }
        const branchSelector = '[aria-label="Branch from snapshot ' + baselineHead + '"]';
        const offered = await evaluate('Boolean(document.querySelector(' + JSON.stringify(branchSelector) + '))');
        check(offered, 'snapshot list offers Branch from the baseline snapshot', { baselineHead });
        if (offered) {
          await click(branchSelector);
          check(await until('Boolean(document.querySelector("#confirm-dialog")?.open)', 3000), 'Branch asks for confirmation');
          await click('#confirm-ok');
          await until(`/Editing version-/.test(document.querySelector('#status').textContent)`, 5000);
          await idle();
        }
        const branch = git('branch', '--show-current');
        now = await ui();
        check(/^version-/.test(branch), 'snapshot Branch checks out a new branch', { branch, now });
        check(/Editing version-/.test(now.status), 'snapshot Branch reports the new branch', now);
      } else {
        check(false, 'snapshot Branch could not run because Compare versions did not open', now);
      }
    } else {
      await mute('drums', 'pass');
      await idle();
      check((await saved()).drums.mute === true, 'earlier edit is saved before the pending rejection');
      await mute('keys', 'hold');
      check(await until('window.__paw.inflight === 1', 4000) && held.length === 1, 'pending inline Mute save is held');
      await click('#session-undo');
      await sleep(500);
      let now = await ui();
      check(((await counts())['/api/undo'] || 0) === 0, 'Undo waits while the inline Mute save is pending', now);
      check(now.undoDisabled === true, 'Undo shows busy while waiting for the pending save', now);
      await answer(held.shift(), 'fail');
      await sleep(700);
      await idle();
      await until(`/Could not undo/i.test(document.querySelector('#status').textContent)`, 5000);
      now = await ui();
      let tracks = await saved();
      check(((await counts())['/api/undo'] || 0) === 0, 'a pending save failure stops Undo from stepping over it', now);
      check(tracks.drums.mute === true, 'the earlier edit remains saved when the pending save fails', { now, tracks });
      check(now.keysNote === 'Mute failed', 'pending rejected Mute keeps its specific inline note', now);
      check(now.alertHidden && /Could not undo/i.test(now.status), 'Undo is stopped with visible status, not a silent no-op', now);

      const undoBefore = (await counts())['/api/undo'] || 0;
      await click('#session-undo');
      await idle();
      await until(`/Undid:/.test(document.querySelector('#status').textContent)`, 5000);
      now = await ui();
      tracks = await saved();
      check(((await counts())['/api/undo'] || 0) === undoBefore + 1, 'Undo recovers after the rolled-back control error settles', now);
      check(tracks.drums.mute === false, 'recovered Undo reverses the earlier edit', { now, tracks });
      check(/Undid:/.test(now.status), 'recovered Undo reports what it undid', now);
      check(now.keysNote === 'Mute failed', 'recovered Undo keeps the inline note for its own control', now);

      const redoBefore = (await counts())['/api/redo'] || 0;
      await click('#session-redo');
      await idle();
      await until(`/Redid:/.test(document.querySelector('#status').textContent)`, 5000);
      now = await ui();
      tracks = await saved();
      check(((await counts())['/api/redo'] || 0) === redoBefore + 1, 'Redo still works after recovery', now);
      check(tracks.drums.mute === true, 'recovered Redo reapplies the earlier edit', { now, tracks });
      check(/Redid:/.test(now.status), 'recovered Redo reports what it redid', now);

      await mute('keys', 'pass');
      await idle();
      now = await ui();
      tracks = await saved();
      check(now.keysNote === '', 'latest-attempt retry of the control clears its note', now);
      check(tracks.keys.mute === true, 'latest-attempt retry saves the control', { now, tracks });
    }
    check(exceptions.length === 0, 'no page exceptions', exceptions.slice(0, 3));
  } finally {
    closing = true;
    try { await browser?.kill('SIGKILL'); } catch {}
    try { await studio?.close(); } catch {}
    try { await cleanup(tmp); } catch {}
  }
  assert.deepEqual(failures, [], kind + ' history after edit failure');
}

await runCase('settled');
await runCase('pending');
console.log('history-after-edit-failure browser: settled and pending cases passed');
