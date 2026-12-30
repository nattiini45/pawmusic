// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/track-save-failure.browser.mjs
// When the server rejects a mute or solo from an arrangement track, the musician sees it beside that track's name:
// "Mute failed" or "Solo failed" for an attempt to switch it on, and "Still muted" or "Still soloed" when an attempt
// to switch it off fails and it remains on. The control rolls back and stays where it was tapped, and no clipped
// copy of the global alert appears. A later successful save of the same control clears it. Rejections are injected
// with the DevTools Fetch domain; everything else is the real Studio on synthetic MIDI with an isolated profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const LONG = 'strings-and-choir-doubled-lead';
const notes = (pitch) => Array.from({ length: 8 }, (_, i) => ({ beat: i * 2, dur: 1, pitch, vel: 100, ch: 0, track: 0 }));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const tmp = await tempDir('paw-save-fail-');
const dir = join(tmp, 'song');
let studio;
let browser;
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
try {
  await makeSong({ python: findPython(), root: dir, name: 'Save Lanes', bpm: 100, bars: 4, tracks: [
    { id: 'drums', engine: synth('kit'), notes: notes(36).map((n) => ({ ...n, ch: 9 })) },
    { id: 'bass', engine: synth('sub_bass'), notes: notes(36) },
    { id: 'keys', engine: synth('pluck'), notes: notes(60) },
    { id: 'keys-lead', engine: synth('sub_bass'), notes: notes(36) },
    { id: LONG, engine: synth('pad'), notes: notes(48) },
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
      pending.get(item.id)?.(item);
    }
  });
  send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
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
  async function until(expression) {
    for (let i = 0; i < 250; i++) {
      if (await evaluate(expression)) return;
      await sleep(100);
    }
    throw new Error(expression + ' timed out. ' + JSON.stringify(exceptions));
  }
  const idle = async () => {
    await until('window.__paw && window.__paw.inflight === 0');
    await sleep(400);
    await evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
  };
  const saved = async (track) => (await get(studio.base, '/api/song?id=demo&fresh=1')).data.song.tracks[track];
  // What the musician and assistive technology get for one control: its place, state and description, the track's
  // failure note and whether it is on screen and unobstructed, and whether the global alert shows anything.
  const read = (track, kind) => evaluate('(() => {' +
    ' const sel = ' + JSON.stringify('#timeline [aria-label="' + kind + ' ' + track + '"]') + ';' +
    ' const el = document.querySelector(sel); const box = el.getBoundingClientRect();' +
    ' const row = el.closest(".track"); const note = row.querySelector(".track-fail");' +
    ' const nb = note && note.textContent ? note.getBoundingClientRect() : null;' +
    ' const seen = (b, node) => { if (!b) return false; const pts = [[b.left + 2, b.top + b.height / 2], [b.right - 2, b.top + b.height / 2]];' +
    '   return b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight && pts.every(([x, y]) => node.contains(document.elementFromPoint(x, y))); };' +
    ' const described = (el.getAttribute("aria-describedby") || "").split(" ").map((id) => document.getElementById(id)).filter(Boolean).map((n) => n.textContent).join(" ");' +
    ' const title = row.querySelector(".track-title").getBoundingClientRect(); const alertNode = document.querySelector("#alert");' +
    ' const nm = row.querySelector(".track-name"); const state = row.querySelector(".track-state:not(.track-fail)");' +
    ' return { x: box.x + box.width / 2, y: box.y + box.height / 2, top: box.top, pressed: el.getAttribute("aria-pressed"), focused: document.activeElement === el,' +
    '   note: note ? note.textContent : null, noteRole: note && note.getAttribute("role"), noteSeen: seen(nb, note), noteInsideTitle: !nb || nb.right <= title.right + 0.5,' +
    '   nameFits: nm.scrollWidth <= nm.clientWidth + 0.5, nameWidth: Math.round(nm.clientWidth), nameNeeds: Math.round(nm.scrollWidth),' +
    '   stateText: state ? state.textContent : "", stateVisible: Boolean(state && state.textContent && state.getBoundingClientRect().width > 1),' +
    '   described, alert: alertNode.hidden ? "" : alertNode.textContent }; })()');
  await page('Fetch.enable', { patterns: [{ urlPattern: '*/api/track/update*' }] });
  await page('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__paw = { inflight: 0, completed: 0 }; const f = window.fetch; window.fetch = async (...a) => { const watched = /\\/api\\/(track|song)\\b/.test(String(a[0] && a[0].url || a[0])); if (watched) window.__paw.inflight += 1; try { return await f(...a); } finally { if (watched) { window.__paw.inflight -= 1; window.__paw.completed += 1; } } };' });

  for (const view of [{ name: 'phone', metrics: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } }, { name: 'desktop', metrics: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false } }]) {
    const phone = view.metrics.mobile;
    await page('Emulation.setDeviceMetricsOverride', view.metrics);
    await page('Emulation.setTouchEmulationEnabled', { enabled: phone, maxTouchPoints: phone ? 5 : 1 });
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    await until("document.querySelector('#timeline [aria-label=\"Mute keys\"]') && document.querySelector('#song-line').textContent.includes('BPM')");
    await idle();
    const press = async (x, y) => {
      if (phone) {
        await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await sleep(50);
        await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await page('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      }
    };
    const show = async (track) => {
      await evaluate('(() => { const top = document.querySelector(' + JSON.stringify('#timeline [aria-label="Mute ' + track + '"]') + ').getBoundingClientRect().top + scrollY;' +
        ' window.scrollTo(0, top - Math.min(Math.round(innerHeight * 0.5), top - 40)); })()');
      await idle();
    };
    // One tap on a control, the server answering with each action in turn; the control must not move.
    const tap = async (track, kind, actions, label) => {
      const before = await read(track, kind);
      plan.push(...actions);
      await press(before.x, before.y);
      await idle();
      const after = await read(track, kind);
      check(Math.abs(after.top - before.top) <= 2, view.name + ' ' + label + ': ' + kind + ' ' + track + ' moved ' + before.top.toFixed(1) + ' -> ' + after.top.toFixed(1));
      check(after.focused, view.name + ' ' + label + ': focus left ' + kind + ' ' + track);
      check(after.alert === '', view.name + ' ' + label + ': the global alert shows "' + after.alert + '"');
      return { before, after };
    };
    const expectNote = async (track, kind, text, label) => {
      const now = await read(track, kind);
      check(now.note === text, view.name + ' ' + label + ': ' + track + ' note is ' + JSON.stringify(now.note) + ', expected ' + JSON.stringify(text));
      if (text) {
        check(now.noteSeen, view.name + ' ' + label + ': the ' + track + ' note is not fully on screen');
        check(now.noteInsideTitle, view.name + ' ' + label + ': the ' + track + ' note runs past the track title');
        check(now.noteRole === 'status', view.name + ' ' + label + ': the ' + track + ' note is not announced (role ' + now.noteRole + ')');
        check(now.described.includes(text), view.name + ' ' + label + ': ' + kind + ' ' + track + ' is not described by the note (' + JSON.stringify(now.described) + ')');
      }
      return now;
    };

    await show('keys');
    const start = (await saved('keys')).mute;
    let r = await tap('keys', 'Mute', ['fail'], 'rejected mute');
    check(r.after.pressed === String(start), view.name + ' rejected mute: pressed ' + r.after.pressed + ' after rollback, saved is ' + start);
    check((await saved('keys')).mute === start, view.name + ' rejected mute: the server state changed');
    await expectNote('keys', 'Mute', 'Mute failed', 'rejected mute');
    r = await tap('keys', 'Mute', ['pass'], 'retry');
    check(r.after.pressed === String(!start) && (await saved('keys')).mute === !start, view.name + ' retry: mute did not save');
    await expectNote('keys', 'Mute', '', 'retry');

    await show('bass');
    await tap('bass', 'Solo', ['fail'], 'rejected solo');
    await expectNote('bass', 'Solo', 'Solo failed', 'rejected solo');
    await expectNote('keys', 'Mute', '', 'other track after rejected solo');
    await tap('drums', 'Mute', ['pass'], 'different track saves');
    await expectNote('bass', 'Solo', 'Solo failed', 'after a different track saved');
    await tap('drums', 'Mute', ['pass'], 'different track saves back');
    await tap('bass', 'Mute', ['fail'], 'second rejection on one track');
    await expectNote('bass', 'Mute', 'Mute failed', 'two rejections on one track');
    await tap('bass', 'Solo', ['fail'], 'the other control rejected again');
    await expectNote('bass', 'Solo', 'Solo failed', 'latest of two rejections');
    await tap('bass', 'Solo', ['pass'], 'solo resolved');
    await expectNote('bass', 'Solo', 'Mute failed', 'one of two resolved');
    await tap('bass', 'Solo', ['pass'], 'solo back');
    await tap('bass', 'Mute', ['pass'], 'mute resolved');
    await expectNote('bass', 'Mute', '', 'both resolved');
    await tap('bass', 'Mute', ['pass'], 'mute back');

    // A slow rejected save that lands after a newer save of the same control succeeded says nothing about what is saved.
    await show('keys');
    const was = (await saved('keys')).mute;
    const first = await read('keys', 'Mute');
    plan.push('hold');
    await press(first.x, first.y);
    await until('window.__paw.inflight === 1');
    const beforeNewer = await evaluate('window.__paw.completed');
    plan.push('pass');
    await press(first.x, first.y);
    for (let i = 0; i < 100 && (await evaluate('window.__paw.completed')) === beforeNewer; i += 1) await sleep(100);
    check((await evaluate('window.__paw.completed')) > beforeNewer, view.name + ' late rejection: the newer save did not complete first');
    check(held.length === 1, view.name + ' late rejection: the first save was not held');
    await answer(held.shift(), 'fail');
    await idle();
    const late = await read('keys', 'Mute');
    check(late.note === '', view.name + ' late rejection: keys note is ' + JSON.stringify(late.note) + ' though the newer save succeeded');
    check(late.pressed === String(was) && (await saved('keys')).mute === was, view.name + ' late rejection: shown ' + late.pressed + ', saved ' + (await saved('keys')).mute + ', expected ' + was);
    check(Math.abs(late.top - first.top) <= 2, view.name + ' late rejection: Mute keys moved');

    // A muted (silent) track whose unmute is rejected stays muted and says so beside its name.
    if (!(await saved('keys')).mute) await tap('keys', 'Mute', ['pass'], 'mute to silent');
    await tap('keys', 'Mute', ['fail'], 'rejected unmute');
    const silent = await expectNote('keys', 'Mute', 'Still muted', 'rejected unmute of a silent track');
    check(silent.pressed === 'true', view.name + ' rejected unmute: Mute keys shows ' + silent.pressed);
    check(silent.nameFits, view.name + ' rejected unmute: the track name is cut off (' + silent.nameWidth + ' of ' + silent.nameNeeds + ' px)');
    check(silent.stateText === 'silent', view.name + ' rejected unmute: the silent state left the page text (' + JSON.stringify(silent.stateText) + ')');
    check(!silent.stateVisible, view.name + ' rejected unmute: the silent word is shown beside the failure as well');
    // The same sustained failure on a second track whose name shares the first one's prefix.
    if (!(await saved('keys-lead')).mute) await tap('keys-lead', 'Mute', ['pass'], 'keys-lead to silent');
    await show('keys-lead');
    await tap('keys-lead', 'Mute', ['fail'], 'keys-lead rejected unmute');
    const lead = await expectNote('keys-lead', 'Mute', 'Still muted', 'keys-lead rejected unmute');
    check(lead.nameFits, view.name + ' keys-lead rejected unmute: the track name is cut off (' + lead.nameWidth + ' of ' + lead.nameNeeds + ' px)');
    check(lead.stateText === 'silent' && !lead.stateVisible, view.name + ' keys-lead rejected unmute: the silent word is shown beside the failure as well');
    await tap('keys-lead', 'Mute', ['pass'], 'keys-lead unmute retried');
    await expectNote('keys-lead', 'Mute', '', 'keys-lead unmute retried');
    // A Solo that was rejected on a silent track leaves its name and the failure readable too.
    await show('keys');
    await tap('keys', 'Solo', ['fail'], 'solo rejected on a silent track');
    const soloSilent = await expectNote('keys', 'Solo', 'Solo failed', 'solo rejected on a silent track');
    check(soloSilent.nameFits, view.name + ' solo on silent: the track name is cut off (' + soloSilent.nameWidth + ' of ' + soloSilent.nameNeeds + ' px)');
    check(soloSilent.stateText === 'silent' && !soloSilent.stateVisible, view.name + ' solo on silent: the silent word is shown beside the failure as well');
    await tap('keys', 'Solo', ['fail'], 'solo retry rejected, still silent');
    await tap('keys', 'Solo', ['pass'], 'solo retried');
    await expectNote('keys', 'Solo', 'Still muted', 'solo retried, unmute still failed');
    await tap('keys', 'Solo', ['pass'], 'solo back off');
    await tap('keys', 'Mute', ['pass'], 'unmute retried');
    await expectNote('keys', 'Mute', '', 'unmute retried');
    // Switching Mute on is still a failed mute, not a "still" state.
    await tap('keys', 'Mute', ['fail'], 'rejected mute after unmute');
    await expectNote('keys', 'Mute', 'Mute failed', 'rejected mute after unmute');
    await tap('keys', 'Mute', ['pass'], 'mute retried after unmute');
    await expectNote('keys', 'Mute', '', 'mute retried after unmute');

    // A held unmute retry: the first unmute is held and later rejected, the retry saves the track again. The held
    // rejection must leave the track as the newer save says, with no failure shown.
    if (!(await saved('keys')).mute) await tap('keys', 'Mute', ['pass'], 'mute before held retry');
    await show('keys');
    const heldFirst = await read('keys', 'Mute');
    plan.push('hold');
    await press(heldFirst.x, heldFirst.y);
    await until('window.__paw.inflight === 1');
    const beforeRetry = await evaluate('window.__paw.completed');
    plan.push('pass');
    await press(heldFirst.x, heldFirst.y);
    for (let i = 0; i < 100 && (await evaluate('window.__paw.completed')) === beforeRetry; i += 1) await sleep(100);
    check((await evaluate('window.__paw.completed')) > beforeRetry, view.name + ' held retry: the retry save did not complete first');
    check(held.length === 1, view.name + ' held retry: the first save was not held');
    await answer(held.shift(), 'fail');
    await idle();
    const afterHeld = await read('keys', 'Mute');
    check(afterHeld.note === '', view.name + ' held retry: keys note is ' + JSON.stringify(afterHeld.note));
    check(afterHeld.pressed === 'true' && (await saved('keys')).mute === true, view.name + ' held retry: shown ' + afterHeld.pressed + ', saved ' + (await saved('keys')).mute);
    check(afterHeld.nameFits && afterHeld.stateVisible && afterHeld.stateText === 'silent', view.name + ' held retry: silent state not shown beside the name');
    check(Math.abs(afterHeld.top - heldFirst.top) <= 2, view.name + ' held retry: Mute keys moved');

    await show(LONG);
    await tap(LONG, 'Mute', ['fail'], 'long name');
    await expectNote(LONG, 'Mute', 'Mute failed', 'long name');
    await tap(LONG, 'Mute', ['pass'], 'long name retry');
    await tap(LONG, 'Mute', ['pass'], 'long name back');
    await expectNote(LONG, 'Mute', '', 'long name resolved');

    // Turning a control off: a rejected Solo off leaves the track soloed and says so; a retry that saves turns it off.
    await show('keys');
    if ((await saved('keys')).mute) await tap('keys', 'Mute', ['pass'], 'unmute before rejected Solo off');
    if (!(await saved('keys')).solo) await tap('keys', 'Solo', ['pass'], 'solo on before rejected off');
    await tap('keys', 'Solo', ['fail'], 'rejected Solo off');
    const soloOff = await expectNote('keys', 'Solo', 'Still soloed', 'rejected Solo off');
    check(soloOff.pressed === 'true' && (await saved('keys')).solo === true, view.name + ' rejected Solo off: shown ' + soloOff.pressed + ', saved ' + (await saved('keys')).solo);
    check(soloOff.nameFits && soloOff.stateText === '', view.name + ' rejected Solo off: keys name or state wrong ' + JSON.stringify([soloOff.nameFits, soloOff.nameWidth, soloOff.nameNeeds, soloOff.stateText]));
    await tap('keys', 'Solo', ['pass'], 'Solo off retried');
    const soloOffDone = await expectNote('keys', 'Solo', '', 'Solo off retried');
    check(soloOffDone.pressed === 'false' && (await saved('keys')).solo === false, view.name + ' Solo off retried: shown ' + soloOffDone.pressed + ', saved ' + (await saved('keys')).solo);
    // The longest similar name keeps its full width beside the failed Solo off wording too.
    await show('keys-lead');
    if ((await saved('keys-lead')).mute) await tap('keys-lead', 'Mute', ['pass'], 'unmute keys-lead before rejected Solo off');
    if (!(await saved('keys-lead')).solo) await tap('keys-lead', 'Solo', ['pass'], 'keys-lead solo on before rejected off');
    await tap('keys-lead', 'Solo', ['fail'], 'keys-lead rejected Solo off');
    const leadSoloOff = await expectNote('keys-lead', 'Solo', 'Still soloed', 'keys-lead rejected Solo off');
    check(leadSoloOff.pressed === 'true' && (await saved('keys-lead')).solo === true, view.name + ' keys-lead rejected Solo off: shown ' + leadSoloOff.pressed + ', saved ' + (await saved('keys-lead')).solo);
    check(leadSoloOff.nameFits, view.name + ' keys-lead rejected Solo off: the track name is cut off (' + leadSoloOff.nameWidth + ' of ' + leadSoloOff.nameNeeds + ' px)');
    await tap('keys-lead', 'Solo', ['pass'], 'keys-lead Solo off retried');
    const leadSoloOffDone = await expectNote('keys-lead', 'Solo', '', 'keys-lead Solo off retried');
    check(leadSoloOffDone.pressed === 'false' && (await saved('keys-lead')).solo === false, view.name + ' keys-lead Solo off retried: shown ' + leadSoloOffDone.pressed + ', saved ' + (await saved('keys-lead')).solo);
    await show('keys');

    // Silent because another track is soloed, not because this one is muted: a rejected mute and its retry.
    if ((await saved('keys')).mute) await tap('keys', 'Mute', ['pass'], 'unmute before other-solo case');
    if (!(await saved('bass')).solo) await tap('bass', 'Solo', ['pass'], 'bass solo for silent-for-other-reason');
    await show('keys');
    const otherSolo = await read('keys', 'Mute');
    check(otherSolo.stateText === 'silent' && otherSolo.stateVisible && (await saved('keys')).mute === false, view.name + ' silent for another reason: setup wrong ' + JSON.stringify([otherSolo.stateText, otherSolo.stateVisible, (await saved('keys')).mute]));
    await tap('keys', 'Mute', ['fail'], 'rejected mute while silent for another reason');
    const otherFail = await expectNote('keys', 'Mute', 'Mute failed', 'rejected mute while silent for another reason');
    check(otherFail.pressed === 'false' && (await saved('keys')).mute === false, view.name + ' silent-for-other-reason reject: shown ' + otherFail.pressed + ', saved ' + (await saved('keys')).mute);
    check(otherFail.nameFits, view.name + ' silent-for-other-reason: the track name is cut off (' + otherFail.nameWidth + ' of ' + otherFail.nameNeeds + ' px)');
    check(otherFail.stateText === 'silent' && !otherFail.stateVisible, view.name + ' silent-for-other-reason: the silent word is shown beside the failure as well');
    await tap('keys', 'Mute', ['pass'], 'mute retried while silent for another reason');
    const otherDone = await expectNote('keys', 'Mute', '', 'mute retried while silent for another reason');
    check(otherDone.pressed === 'true' && (await saved('keys')).mute === true, view.name + ' silent-for-other-reason retry: shown ' + otherDone.pressed + ', saved ' + (await saved('keys')).mute);
    check(otherDone.stateVisible && otherDone.stateText === 'silent', view.name + ' silent-for-other-reason retry: silent state not shown beside the name');
    await tap('keys', 'Mute', ['pass'], 'unmute after silent-for-other-reason');
    await tap('bass', 'Solo', ['pass'], 'bass solo off');
    await expectNote('keys', 'Mute', '', 'silent-for-other-reason cleaned up');

    // Keyboard: Space on a focused Solo, rejected, then accepted.
    await show('keys');
    await evaluate('document.querySelector(\'#timeline [aria-label="Solo keys"]\').focus()');
    for (const action of ['fail', 'pass']) {
      const before = await read('keys', 'Solo');
      plan.push(action);
      for (const type of ['keyDown', 'keyUp']) await page('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: type === 'keyDown' ? ' ' : undefined });
      await idle();
      const after = await expectNote('keys', 'Solo', action === 'fail' ? 'Solo failed' : '', 'keyboard ' + action);
      check(after.focused && Math.abs(after.top - before.top) <= 2, view.name + ' keyboard ' + action + ': Solo keys lost focus or moved');
    }
    await tap('keys', 'Solo', ['pass'], 'keyboard solo back');

    // Undo after a rejected change and its successful retry steps back over the saved change only.
    const keysNow = (await saved('keys')).mute;
    await tap('keys', 'Mute', ['fail'], 'rejected before undo');
    await tap('keys', 'Mute', ['pass'], 'retry before undo');
    check((await saved('keys')).mute === !keysNow, view.name + ' undo setup: retry did not save');
    await evaluate("document.querySelector('#session-undo').click()");
    await idle();
    await until("document.querySelector('#timeline [aria-label=\"Mute keys\"]').getAttribute('aria-pressed') === " + JSON.stringify(String(keysNow)));
    const undone = await read('keys', 'Mute');
    check((await saved('keys')).mute === keysNow, view.name + ' undo: saved mute is ' + (await saved('keys')).mute + ', expected ' + keysNow);
    check(undone.note === '', view.name + ' undo: keys note is ' + JSON.stringify(undone.note));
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
console.log('PASS: rejected mutes and solos show by the track name, roll back in place and clear on a successful save');
