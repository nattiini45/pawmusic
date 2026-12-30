// Run explicitly with Node 22+ and Chrome or Edge: node tests/follow.browser.mjs [stills-folder]
// The follow view in a real page against a real Studio, with an agent working over the MCP connector: the
// switch keeps the song playing, every request the page sends while following is recorded, shortcuts and
// controls are tried, and the song on disk must stay as the agent left it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, pluginRoot, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const stills = process.argv[2] || '';
if (stills) await mkdir(stills, { recursive: true });

const notes = (pitch) => Array.from({ length: 32 }, (_, i) => ({ beat: i, dur: 0.5, pitch, vel: 90, ch: 0 }));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const tracks = [{ id: 'bass', engine: synth('sub_bass'), gain_db: -8, notes: notes(36) }, { id: 'keys', engine: synth('pluck'), gain_db: -10, notes: notes(60) }];

const tmp = await tempDir('paw-follow-page-');
const dir = join(tmp, 'song');
let studio;
let browser;
let mcp;
try {
  const python = findPython();
  await makeSong({ python, root: dir, name: 'Follow Sketch', bpm: 120, bars: 8, tracks });
  const second = await makeSong({ python, root: join(tmp, 'second'), name: 'No exports', bpm: 120, bars: 16, tracks });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }, { id: 'second', dir: second }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
  const tool = async (name, args) => {
    const reply = await mcp.request('tools/call', { name, arguments: args });
    assert.equal(reply.result.isError, false, name + ': ' + reply.result.content[0].text);
    return JSON.parse(reply.result.content[0].text);
  };
  const rendered = await tool('studio_render', { songId: 'demo', tag: 'mix', loudness: false });
  for (let i = 0; ; i++) {
    const jobs = await tool('studio_jobs', {});
    const mine = (jobs.jobs || jobs).find((item) => item.id === (rendered.job?.id || rendered.id));
    if (mine?.status === 'done') break;
    assert.ok(!['failed', 'lost'].includes(mine?.status) && i < 600, 'render: ' + JSON.stringify(mine));
    await sleep(500);
  }
  const songHash = async () => {
    const hash = createHash('sha256').update(await readFile(join(dir, 'song.json')));
    for (const name of (await readdir(join(dir, 'midi'))).sort()) hash.update(await readFile(join(dir, 'midi', name)));
    return hash.digest('hex');
  };

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const requests = [];
  const exceptions = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      if (message.id) pending.get(message.id)?.(message);
      else if (message.method === 'Network.requestWillBeSent') requests.push({ method: message.params.request.method, path: new URL(message.params.request.url).pathname, body: message.params.request.postData });
      else if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, (message) => { pending.delete(id); message.error ? reject(new Error(method + ': ' + message.error.message)) : resolve(message.result); });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Runtime.enable');
  await page('Network.enable');
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression) => {
    const out = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
    return out.result.value;
  };
  const until = async (expression, what) => {
    for (let i = 0; i < 600; i++) {
      if (await evaluate(expression).catch(() => false)) return;
      await sleep(100);
    }
    assert.fail('Timed out waiting for ' + what);
  };
  const still = async (name) => {
    if (stills) await writeFile(join(stills, name + '.png'), Buffer.from((await page('Page.captureScreenshot')).data, 'base64'));
  };
  const click = async (selector) => {
    const box = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
  };
  const key = async (name, code, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await page('Input.dispatchKeyEvent', { type, key: name, code, modifiers, windowsVirtualKeyCode: name.length === 1 ? name.toUpperCase().charCodeAt(0) : name === 'Delete' ? 46 : name === 'ArrowLeft' ? 37 : 0 });
  };
  const where = () => evaluate(`Promise.all([import('/state.js'), import('/playback.js')]).then(([s, p]) => ({ playing: s.state.playing, at: p.position(), song: s.state.songId, mode: s.state.mode }))`);

  await page('Page.enable');
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await until(`Boolean(document.querySelector('.fv-switch') && document.querySelectorAll('#timeline .lane').length > 1)`, 'the editor and the switch');

  // The switch arrives after the song does, so its room has to be there already: nothing may move under a finger.
  for (const [width, height] of [[390, 844], [1440, 900]]) {
    await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    await sleep(500);
    const held = await evaluate(`(() => {
      const home = document.querySelector('.fv-switch-home');
      const spots = () => ['#session-undo', '.transport'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y)]; });
      const filled = spots();
      const kept = [...home.childNodes];
      home.replaceChildren();
      const empty = spots();
      home.append(...kept);
      return { filled, empty };
    })()`);
    assert.deepEqual(held.empty, held.filled, 'at ' + width + ' px the editor moves when the switch arrives');
  }

  await click('#play');
  await until(`import('/playback.js').then((p) => p.position() > 1)`, 'playback');
  const before = await where();
  await click('.fv-switch [data-view=follow]');
  await until(`Boolean(document.querySelector('#follow:not([hidden]) .fv-row'))`, 'the follow view');
  await sleep(700);
  const after = await where();
  assert.equal(after.playing, true, 'the switch stopped playback');
  assert.ok(after.at > before.at && after.at < before.at + 8, 'the switch moved the playhead: ' + before.at + ' → ' + after.at);
  assert.deepEqual([after.song, after.mode], [before.song, before.mode]);
  const following = requests.length;

  // Use the installed entry point's Codex mode while the musician is already following.
  const codex = startMcp({ mcpData: studio.dataDir, args: [join(pluginRoot, 'miniapp/node/pawmusic-mcp.mjs'), '--codex'] });
  try {
    const action = async (action, args, title) => {
      const { result } = await codex.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args }, title } });
      assert.equal(result.isError, false, result.content[0].text);
      return result.structuredContent;
    };
    const context = await action('get.context');
    assert.equal(context.follow, true);
    assert.equal(context.listening.tag, 'mix');
    assert.equal(context.playhead.playing, true);
    await action('track.update', { track: 'bass', gain_db: -12 }, 'Giving the keys more space');
    await until(`document.querySelector('.fv-now')?.textContent.includes('Giving the keys more space')`, 'the Codex change in Follow');
    await until(`Boolean(document.querySelector('.fv-now [data-detail]'))`, 'the measured change in Follow');
    assert.equal((await where()).playing, true);
  } finally { await codex.close(); }

  // A page in Follow is still a page client: it says whether the song plays and answers for unsaved work.
  const ask = (action) => tool('studio_action', { action: 'transport', args: { id: 'demo', action } });
  assert.equal((await ask('status')).playing, true, 'Studio is told nothing plays while Follow plays the song');
  assert.equal((await ask('flush')).saved, true, 'the follow view did not answer for unsaved work');
  assert.equal((await ask('pause')).playing, false);
  assert.equal((await where()).playing, false, 'a pause from the agent did not reach the follow view');
  assert.equal((await ask('play')).playing, true);

  await tool('studio_say', { songId: 'demo', doing: 'Lifting the keys', tracks: ['keys'] });
  await tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes(64) });
  await until(`Boolean(document.querySelector('.fv-now h2')?.textContent.includes('keys'))`, 'the change in the account');
  await still('following');
  // The editor's review of the agent's effects has buttons that write: it waits for the editor.
  await tool('studio_set_fx', { songId: 'demo', track: 'keys', fx: [{ fx: 'paw:eq', id: 'eq-1', params: {} }] });
  await until(`Boolean(document.querySelector('.fv-now h2')?.textContent.includes('tone shaping'))`, 'the effect in the account');
  await sleep(1500);
  // The title is in everyday words; the control names wait behind Details.
  assert.equal(await evaluate(`document.querySelector('.fv-now .fv-values')`), null, 'the details show before the card is opened');
  await click('.fv-now [data-detail]');
  await until(`Boolean(document.querySelector('.fv-now .fv-values')?.textContent.includes('EQ'))`, 'the details of the opened card');
  await click('.fv-now [data-detail]');
  await until(`!document.querySelector('.fv-now .fv-values')`, 'the card closed again');
  await click('.fv-entry-h');
  assert.equal(await evaluate(`document.querySelector('.fv-entry.sel .fv-values') !== null`), true, 'an opened card in the story shows its details');
  await click('.fv-entry-h');
  assert.equal(await evaluate(`document.querySelectorAll('dialog[open]').length`), 0, 'a dialog opened over the follow view');
  // The card at the top grows when its picture is drawn, after the cards below were fitted: none is left cut off.
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 600, deviceScaleFactor: 1, mobile: false });
  await sleep(700);
  const cut = `(() => { const log = document.querySelector('.fv-log'); const end = log.getBoundingClientRect().bottom + 1; return [...log.children].filter((item, index) => index && !item.hidden && item.getBoundingClientRect().bottom > end).length; })()`;
  await evaluate(`(() => { const taller = document.createElement('div'); taller.id = 'taller'; taller.style.cssText = 'flex:none;height:400px'; document.querySelector('.fv-now').append(taller); })()`);
  await sleep(700);
  assert.equal(await evaluate(cut), 0, 'a card is left cut off under the card at the top');
  await evaluate(`document.querySelector('#taller')?.remove()`);
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const left = await songHash();
  await evaluate(`import('/playback.js').then((p) => { p.pause(); p.seek(1.25); })`);
  const idle = await where();
  await evaluate(`import('/playback.js').then((p) => {
    for (const side of ['before', 'after', 'before']) document.querySelector('.fv-now [data-hear=' + side + ']').click();
    p.pause();
    p.seek(2.5);
  })`);
  await sleep(300);
  assert.deepEqual(await where(), { ...idle, mode: 'master', at: 2.5 });
  assert.equal(await evaluate(`import('/state.js').then(({state}) => state.audition.side === 'before' && !state.audition.ab)`), true);
  await click('.fv-now [data-hear=before]');
  await evaluate(`import('/playback.js').then((p) => p.seek(1.25))`);
  await click('.fv-now [data-hear=before]');
  await until(`import('/follow-hear.js').then((h) => ['playing', 'failed'].includes(h.hearing()?.status))`, 'the live preview');
  const pair = await evaluate(`import('/state.js').then(({state}) => {
    const player = window.testPlayer = state.audition;
    window.testClock = player?.when;
    window.firstLevels = player?.used;
    return { running: !!player?.ab, message: document.querySelector('.fv-wait')?.textContent || '' };
  })`);
  assert.ok(pair.running, 'both sides must reach the monitor: ' + pair.message);
  await sleep(300);
  const a = await where();
  await click('.fv-now [data-hear=after]');
  await sleep(150);
  const b = await where();
  assert.ok(a.at > 1.25 && b.at > a.at && b.at < a.at + 1);
  assert.equal(await evaluate(`import('/state.js').then(({state}) => state.audition === testPlayer && testPlayer.when === testClock && testPlayer.side === 'after')`), true);
  assert.equal(await evaluate(`Promise.all([import('/song.js'), import('/state.js')]).then(async ([song, {state}]) => {
    await song.loadSong(state.songId, { keepTag: true });
    return state.playing && state.audition === testPlayer && testPlayer.when === testClock;
  })`), true, 'reading the current song again stopped or restarted a comparison');
  assert.equal(await evaluate(`testPlayer.measuring.then(() => testPlayer.used === firstLevels && testPlayer.used !== testPlayer.pair)`), true, 'level changes wait while listening');
  assert.equal(requests.some((r) => r.path === '/api/follow/render'), false);
  for (const [width, height] of [[1000, 650], [320, 800], [390, 844]]) {
    await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 });
    await sleep(250);
    assert.equal(await evaluate(`(() => {
      const note = document.querySelector('.fv-now .fv-audition');
      const top = note.getBoundingClientRect().top;
      if (note.getBoundingClientRect().bottom > note.parentElement.getBoundingClientRect().bottom) return false;
      return [...document.querySelectorAll('.fv-now .fv-look *')].every((item) => item.getBoundingClientRect().bottom <= top);
    })()`), true, 'the comparison label or exact button is clipped or covered at ' + width);
  }
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await click('.fv-play');
  await evaluate(`import('/playback.js').then((p) => p.seek(4))`);
  assert.equal((await where()).at, 4);
  const buffered = await evaluate(`Promise.all([import('/follow-live.js'), import('/live.js')]).then(async ([{Comparison}, {live}]) => {
    const job = Object.create(Comparison.prototype);
    let calls = 0;
    Object.assign(job, {
      ab: {}, next: 24576, through: 576000, until: live.ctx.currentTime * 48000 + 24576,
      controller: new AbortController(), levels: [null, null], padding: [0, 0], plans: [{tracks:{}}, {tracks:{}}],
      complete() { calls++; },
    });
    const pending = job.measure();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const first = calls;
    job.until = live.ctx.currentTime * 48000 + 3 * 48000;
    await pending;
    return [first, calls];
  })`);
  assert.deepEqual(buffered, [0, 1], 'the full track print must wait for audio to be buffered');
  await click('.fv-play');
  await until(`import('/playback.js').then((p) => p.position() > 4.1)`, 'the comparison restarting');
  assert.equal(await evaluate(`testPlayer.used === testPlayer.pair`), true, 'both sides take their levels on restart');
  await click('.fv-now [data-hear=after]');
  await until(`import('/state.js').then(({state}) => !state.audition && state.playing)`, 'back to now');
  const back = await where();
  assert.equal(back.mode, idle.mode);
  assert.ok(back.at >= 4.1 && back.at < 6);
  assert.equal(await evaluate(`!testPlayer.meter && !testPlayer.readers && !testPlayer.sources.size`), true);
  await click('.fv-now [data-hear=before]');
  await until(`document.querySelector('.fv-now [data-exact=before]') && import('/state.js').then(({state}) => state.playing)`, 'the second comparison');
  await page('Network.setBlockedURLs', { urls: ['*/api/follow/audio?*'] });
  await click('.fv-now [data-exact=before]');
  await until(`import('/follow-hear.js').then((h) => h.hearing()?.status !== 'preparing')`, 'the missing export');
  await page('Network.setBlockedURLs', { urls: [] });
  assert.equal(await evaluate(`document.querySelector('.fv-now .fv-audition span')?.textContent`), 'Finished mix unavailable');
  assert.equal(await evaluate(`document.querySelector('.fv-now .fv-wait')?.textContent`), 'Studio couldn’t play the finished file. Try again.');
  assert.equal(await evaluate(`document.querySelector('.fv-now [data-exact=before]').getAttribute('aria-label')`), 'Hear the finished export before this change');
  await click('.fv-now [data-exact=before]');
  await until(`import('/state.js').then(({state}) => !state.audition && !!state.hearUrl && state.playing)`, 'the exact mix on request');
  assert.ok(requests.some((r) => r.path === '/api/follow/render'));
  await click('.fv-now [data-hear=before]');
  await until(`import('/state.js').then(({state}) => !state.hearUrl && !state.audition && state.playing)`, 'the active mix again');
  const earlier = '.fv-log li:first-child [data-hear=';
  await evaluate(`document.querySelector('${earlier}before]').click()`);
  await until(`import('/state.js').then(({state}) => state.audition?.side === 'before' && state.playing)`, 'a previous change');
  await page('Emulation.setDeviceMetricsOverride', { width: 1000, height: 630, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  assert.equal(await evaluate(`[...document.querySelectorAll('${earlier}after]')].some((node) => node.offsetWidth > 0)`), true, 'the other side of an earlier change disappeared when its card grew');
  await evaluate(`document.querySelector('${earlier}after]').click()`);
  assert.equal(await evaluate(`import('/state.js').then(({state}) => state.audition?.side)`), 'after');
  assert.deepEqual(await evaluate(`(() => {
    const note = document.querySelector('.fv-log li:first-child .fv-audition');
    const button = note.querySelector('[data-exact]');
    return [note.querySelector('span').textContent, button.textContent, button.getAttribute('aria-label')];
  })()`), ["Live · without the export's final loudness", 'Hear the finished export', 'Hear the finished export after this change']);
  await evaluate(`document.querySelector('${earlier}after]').click()`);
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const edge = await evaluate(`import('/ab-switch.js').then(async ({ ABSwitch }) => {
    const ctx = new OfflineAudioContext(2, 4800, 48000);
    const ab = new ABSwitch(ctx, ctx.destination, 'before');
    const buffer = ctx.createBuffer(2, 4800, 48000);
    for (let c = 0; c < 2; c++) buffer.getChannelData(c).set(Float32Array.from({ length: 4800 }, (_, i) => 0.25 * Math.sin(i / (c + 7))));
    for (const input of [ab.before, ab.after]) {
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(input);
      source.start();
    }
    ab.select('after');
    const out = await ctx.startRendering();
    return [0, 1].map((c) => {
      const delta = out.getChannelData(c).map((v, i) => Math.abs(v - buffer.getChannelData(c)[i]));
      const peak = Math.max(...delta);
      return { peak, frame: delta.indexOf(peak) };
    });
  })`);
  console.log('Identical sides through the switch:', edge);
  assert.ok(edge.every((c) => c.peak < 1e-7));

  // Everything a person could try: the editor's shortcuts, every control of the view, and the page's own write helpers.
  await key('z', 'KeyZ', 2);
  await key('y', 'KeyY', 2);
  await key('z', 'KeyZ', 4);
  await key('s', 'KeyS', 2);
  await key('Delete', 'Delete');
  for (const selector of ['.fv-lane', '.fv-entry-h', '.fv-play', '.fv-play']) if (await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) await click(selector);
  assert.equal(await evaluate(`document.querySelector('.app').inert`), true);
  const tried = await evaluate(`import('/api.js').then(async (api) => Promise.all(['/api/undo', '/api/track/update', '/api/render', '/api/config', '/api/snapshot'].map((path) => api.postJson(path, { id: 'demo', track: 'keys', gain_db: -40 }).then(() => 'SENT ' + path, (error) => error.code))))`);
  assert.deepEqual(tried, ['follow_view', 'follow_view', 'follow_view', 'follow_view', 'follow_view']);
  await sleep(1500);
  const sent = requests.slice(following).filter((item) => !['GET', 'HEAD'].includes(item.method));
  const unexpected = sent.filter((item) => !(item.path === '/api/session/reply' || item.path === '/api/midi/review' || (item.path === '/api/levels' && JSON.parse(item.body).lanes === undefined)));
  assert.deepEqual(unexpected, [], 'the page sent a write while following');
  assert.equal(await songHash(), left, 'the song changed while following');
  const requestCount = requests.length - following;

  await click('.fv-switch [data-view=edit]');
  await until(`document.querySelector('#follow').hidden`, 'the editor again');
  assert.equal(await evaluate(`document.querySelector('.app').inert`), false);
  await until(`Boolean(document.querySelector('#fx-review-dialog[open]'))`, 'the review that waited');
  await evaluate(`document.querySelector('#fx-review-dialog').close()`);
  await click('.fv-switch [data-view=follow]');
  await until(`!document.querySelector('#follow').hidden`, 'Follow again');
  const select = (id) => evaluate(`import('/song.js').then((song) => song.loadSong(${JSON.stringify(id)}))`);
  const compare = async () => {
    await until(`Boolean(document.querySelector('.fv-now [data-hear=before]'))`, 'a comparison button');
    await click('.fv-now [data-hear=before]');
    await until(`import('/state.js').then(({state}) => state.playing && state.audition?.side === 'before')`, 'before playing');
    await evaluate(`import('/state.js').then(({state}) => { window.run = state.audition; window.startedAt = run.when; })`);
  };
  const released = () => evaluate(`import('/state.js').then(({state}) => !state.audition && !state.hearUrl && !state.playing && !run.ab && !run.readers && !run.sources.size)`);
  await evaluate(`import('/playback.js').then(p => p.stopAll())`);
  await compare();
  await tool('studio_set_fx', { songId: 'demo', track: 'keys', fx: [{ fx: 'paw:trim', id: 'new', params: { gain_db: -3 } }] });
  await until(`import('/state.js').then(({state}) => state.song?.song.tracks.keys.fx[0]?.id === 'new')`, 'the latest agent setting in the editor');
  assert.ok(await evaluate(`run.ab && run.when === startedAt`));
  const atExit = (await where()).at;
  await click('.fv-switch [data-view=edit]');
  await until(`import('/state.js').then(({state}) => !state.audition && !state.hearUrl && state.playing)`, 'the latest song in Edit');
  const resumed = await where();
  assert.ok(resumed.at >= atExit && resumed.at < atExit + 2);
  assert.ok(await evaluate(`!run.ab && !run.readers && !run.sources.size`));
  await evaluate(`document.querySelector('#fx-review-dialog[open]')?.close()`);
  await click('#play');
  await until(`import('/state.js').then(({state}) => !state.playing)`, 'editor pause');
  await click('#play');
  await until(`import('/state.js').then(({state}) => state.playing && !state.audition && state.song.song.tracks.keys.fx[0].id === 'new')`, 'editor Play');
  await click('.fv-switch [data-view=follow]');
  await until(`!document.querySelector('#follow').hidden`, 'another comparison');
  await compare();
  await select('second');
  assert.ok(await released(), 'switching songs left a comparison running');
  await until(`document.querySelector('.fv-song').textContent === 'No exports' && !document.querySelector('.fv-now [data-hear]')`, 'second song');
  const effect = (gain) => tool('studio_set_fx', { songId: 'second', track: 'keys', fx: [{ fx: 'paw:trim', id: 'trim', params: { gain_db: gain } }] });
  await effect(1);
  await compare();
  await effect(2);
  await effect(3);
  await until(`import('/state.js').then(({state}) => !state.render && state.song?.song.tracks.keys.fx[0]?.params.gain_db === 3)`, 'two agent edits without a render');
  assert.ok(await evaluate(`import('/state.js').then(({state}) => state.playing && state.audition === run && run.when === startedAt && run.time() > 0)`), 'a journal reload interrupted playback');
  await evaluate(`import('/playback.js').then(p => p.stopAll())`);
  assert.ok(await released(), 'Stop left a live comparison');
  await compare();
  await page('Network.setBlockedURLs', { urls: ['*/api/song?*'] });
  await select('second');
  await page('Network.setBlockedURLs', { urls: [] });
  assert.ok(await released(), 'a failed load left a comparison running');
  await click('.fv-switch [data-view=edit]');
  await until(`document.querySelector('#follow').hidden`, 'the second editor');
  await evaluate(`document.querySelector('#fx-review-dialog[open]')?.close()`);
  const saved = await evaluate(`Promise.all([import('/midi.js'), import('/song.js')]).then(async ([midi, song]) => {
    await midi.loadMidi('bass');
    const roll = midi.roll;
    roll.selectNotes([roll.getNotes()[0]]);
    roll.duplicateSelection();
    const queued = midi.pendingSave?.notes.length;
    await song.loadSong('second', { inPlace: true });
    return [queued, roll.getNotes().length, Boolean(midi.pendingSave || midi.inFlightSave)];
  })`);
  assert.deepEqual(saved, [33, 33, false], 'a reload lost unsaved notes');
  assert.deepEqual(exceptions, []);
  console.log('follow view: switch keeps playback; ' + requestCount + ' requests while following, ' + sent.length + ' non-GET (' + [...new Set(sent.map((item) => item.path))].join(', ') + '), none writing; song unchanged');
} finally {
  browser?.kill();
  await mcp?.close();
  await studio?.close();
  await sleep(300);
  await cleanup(tmp).catch(() => {});
}
