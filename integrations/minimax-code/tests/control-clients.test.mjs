// Page and window together: each polling client gets only its own work, requests follow
// whoever was used last, stop/pause reach everyone, and flush skips the writer or a silent client.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { dashboard } from '../miniapp/node/control.mjs';
import { cleanup, dashboardCookie, makeStubEngine, makeStubSong, startStudio, tempDir } from './_harness.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withLive(prefix, run) {
  const real = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  const dir = await tempDir(prefix);
  const live = dashboard(dir);
  const next = (client, kind, idle, keepalive = false) => live.next({ client, kind, idle, keepalive });
  try {
    await run({ live, dir, next, advance: (ms) => { now += ms; }, at: () => now });
  } finally {
    Date.now = real;
    await live.close();
    await cleanup(dir);
  }
}

const page = 'page-1111-aaaa';
const windowClient = 'window-2222-bbbb';

test('page and window both poll: whoever was used last gets the next request', async () => {
  await withLive('paw-clients-used-', async ({ live, next, advance }) => {
    assert.deepEqual(next(windowClient, 'window'), {});
    assert.deepEqual(next(page, 'page'), {}, 'the page connected last but neither has been used');

    // Neither used: the window gets it over the page that connected last.
    const first = live.dispatch('context', { action: 'read' });
    const toWindow = next(windowClient, 'window');
    assert.ok(toWindow.id, 'the window receives the request');
    assert.deepEqual(next(page, 'page'), {}, 'the page receives nothing');
    assert.equal(live.reply({ id: toWindow.id, client: windowClient, result: { from: 'window' } }), true);
    assert.deepEqual(await first, { from: 'window' });

    // The page was used last.
    advance(1000);
    assert.deepEqual(next(page, 'page', 0), {});
    assert.deepEqual(next(windowClient, 'window', 3000), {});
    const second = live.dispatch('transport', { action: 'status' });
    const toPage = next(page, 'page');
    assert.ok(toPage.id, 'the page receives the request');
    assert.deepEqual(next(windowClient, 'window'), {});
    assert.equal(live.reply({ id: toPage.id, client: page, result: { from: 'page' } }), true);
    assert.deepEqual(await second, { from: 'page' });

    // The window was used last.
    advance(1000);
    assert.deepEqual(next(page, 'page', 3000), {});
    assert.deepEqual(next(windowClient, 'window', 0), {});
    const third = live.dispatch('compare', { action: 'status' });
    const toWindowAgain = next(windowClient, 'window');
    assert.ok(toWindowAgain.id, 'the window receives the request again');
    assert.deepEqual(next(page, 'page'), {});
    assert.equal(live.reply({ id: toWindowAgain.id, client: windowClient, result: { from: 'window-again' } }), true);
    assert.deepEqual(await third, { from: 'window-again' });
  });
});

test('with no window and none used, the page connected last gets the request', async () => {
  await withLive('paw-clients-pages-', async ({ live, next, advance }) => {
    const firstPage = 'page-first-1111';
    const secondPage = 'page-second-2222';
    assert.deepEqual(next(firstPage, 'page'), {});
    advance(10);
    assert.deepEqual(next(secondPage, 'page'), {});
    const request = live.dispatch('transport', { action: 'status' });
    const delivered = next(secondPage, 'page');
    assert.ok(delivered.id, 'the later page receives the request');
    assert.deepEqual(next(firstPage, 'page'), {});
    assert.equal(live.reply({ id: delivered.id, client: secondPage, result: { from: 'second' } }), true);
    assert.deepEqual(await request, { from: 'second' });
  });
});

test('stop and pause go to every client, with the answer from the client used last', async () => {
  await withLive('paw-clients-stop-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page', 3000), {});
    assert.deepEqual(next(windowClient, 'window', 0), {});

    const stop = live.dispatch('transport', { action: 'stop' });
    const pageStop = next(page, 'page');
    const windowStop = next(windowClient, 'window');
    assert.ok(pageStop.id && windowStop.id, 'both clients receive stop');
    assert.notEqual(pageStop.id, windowStop.id);
    assert.deepEqual(pageStop.body, { action: 'stop' });
    assert.deepEqual(windowStop.body, { action: 'stop' });
    assert.equal(live.reply({ id: pageStop.id, client: page, error: 'This page cannot stop.' }), true);
    assert.equal(live.reply({ id: windowStop.id, client: windowClient, result: { playing: false, by: 'window' } }), true);
    assert.deepEqual(await stop, { playing: false, by: 'window' }, 'the page error is ignored');

    const pause = live.dispatch('transport', { action: 'pause' });
    const pagePause = next(page, 'page');
    const windowPause = next(windowClient, 'window');
    assert.ok(pagePause.id && windowPause.id, 'both clients receive pause');
    assert.equal(live.reply({ id: pagePause.id, client: page, result: { playing: false, by: 'page' } }), true);
    assert.equal(live.reply({ id: windowPause.id, client: windowClient, result: { playing: false, by: 'window' } }), true);
    assert.deepEqual(await pause, { playing: false, by: 'window' }, 'the answer comes from the client used last');

    const comparePause = live.dispatch('compare', { action: 'pause' });
    const pageCompare = next(page, 'page');
    const windowCompare = next(windowClient, 'window');
    assert.ok(pageCompare.id && windowCompare.id, 'both clients receive a compare pause');
    assert.equal(live.reply({ id: pageCompare.id, client: page, result: { open: true, paused: 'page' } }), true);
    assert.equal(live.reply({ id: windowCompare.id, client: windowClient, result: { open: true, paused: 'window' } }), true);
    assert.deepEqual(await comparePause, { open: true, paused: 'window' }, 'the client used last answers when it is comparing');

    const notComparingLast = live.dispatch('compare', { action: 'pause' });
    const pageCompare2 = next(page, 'page');
    const windowCompare2 = next(windowClient, 'window');
    assert.ok(pageCompare2.id && windowCompare2.id, 'both clients still receive the compare pause');
    assert.equal(live.reply({ id: pageCompare2.id, client: page, result: { open: true, paused: 'page' } }), true);
    assert.equal(live.reply({ id: windowCompare2.id, client: windowClient, result: { open: false } }), true);
    assert.deepEqual(await notComparingLast, { open: true, paused: 'page' }, 'the comparing client gives the answer when the last used one is not comparing');

    const noneComparing = live.dispatch('compare', { action: 'pause' });
    const pageCompare3 = next(page, 'page');
    const windowCompare3 = next(windowClient, 'window');
    assert.ok(pageCompare3.id && windowCompare3.id);
    assert.equal(live.reply({ id: pageCompare3.id, client: page, result: { open: false } }), true);
    assert.equal(live.reply({ id: windowCompare3.id, client: windowClient, result: { open: false } }), true);
    assert.deepEqual(await noneComparing, { open: false });
  });
});

test('flush reaches every client except the writer', async () => {
  await withLive('paw-clients-flush-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page'), {});
    assert.deepEqual(next(windowClient, 'window'), {});

    const both = live.dispatch('transport', { action: 'flush' });
    const pageFlush = next(page, 'page');
    const windowFlush = next(windowClient, 'window');
    assert.ok(pageFlush.id && windowFlush.id, 'both clients receive the flush');
    assert.notEqual(pageFlush.id, windowFlush.id);
    assert.deepEqual(pageFlush.body, { action: 'flush' });
    assert.deepEqual(windowFlush.body, { action: 'flush' });
    assert.equal(live.reply({ id: pageFlush.id, client: page, result: { saved: true } }), true);
    assert.equal(live.reply({ id: windowFlush.id, client: windowClient, result: { saved: true } }), true);
    assert.deepEqual(await both, { saved: true });

    const windowWriting = live.dispatch('transport', { action: 'flush' }, { except: windowClient });
    assert.deepEqual(next(windowClient, 'window'), {}, 'the writing window is not asked to flush itself');
    const pageOnly = next(page, 'page');
    assert.ok(pageOnly.id, 'the other client is asked');
    assert.equal(live.reply({ id: pageOnly.id, client: page, result: { saved: true } }), true);
    assert.deepEqual(await windowWriting, { saved: true });
  });
});

test('a flush refused by one client stops the write and names that client', async () => {
  await withLive('paw-clients-refuse-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page'), {});
    assert.deepEqual(next(windowClient, 'window'), {});
    const flush = live.dispatch('transport', { action: 'flush' });
    const pageFlush = next(page, 'page');
    const windowFlush = next(windowClient, 'window');
    assert.ok(pageFlush.id && windowFlush.id);
    assert.equal(live.reply({ id: pageFlush.id, client: page, error: 'Pending MIDI could not be saved.' }), true);
    assert.equal(live.reply({ id: windowFlush.id, client: windowClient, result: { saved: true } }), true);
    await assert.rejects(flush, (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'control_failed');
      assert.match(error.message, /A Studio page could not save its pending edits: Pending MIDI could not be saved\./);
      assert.equal(error.message.includes(page), false, 'the message does not carry the client id');
      return true;
    });
  });
});

test('a flush continues when one client goes silent', async () => {
  await withLive('paw-clients-silent-', async ({ live, next, advance }) => {
    assert.deepEqual(next(page, 'page'), {});
    assert.deepEqual(next(windowClient, 'window'), {});
    const flush = live.dispatch('transport', { action: 'flush' });
    const pageFlush = next(page, 'page');
    const windowFlush = next(windowClient, 'window');
    assert.ok(pageFlush.id && windowFlush.id);
    assert.equal(live.reply({ id: pageFlush.id, client: page, result: { saved: true } }), true);
    advance(10_000);
    assert.deepEqual(await flush, { saved: true }, 'the save continues without the silent client');
    assert.equal(live.reply({ id: windowFlush.id, client: windowClient, result: { saved: true } }), false, 'the late reply is not accepted');
    assert.deepEqual(next(windowClient, 'window'), {}, 'its old flush is gone');
  });
});

test('a request to a client that goes silent fails with a plain message', async () => {
  await withLive('paw-clients-gone-', async ({ live, next, advance }) => {
    assert.deepEqual(next(windowClient, 'window'), {});
    assert.deepEqual(next(page, 'page', 0), {});
    const request = live.dispatch('transport', { action: 'status' });
    const delivered = next(page, 'page');
    assert.ok(delivered.id);
    advance(10_000);
    await assert.rejects(request, (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'control_failed');
      assert.equal(error.message, 'A Studio page stopped answering.');
      assert.equal(error.message.includes(page), false, 'the message does not carry the client id');
      return true;
    });
    assert.equal(live.reply({ id: delivered.id, client: page, result: {} }), false);
  });
});

test('what a client sees in an error says its kind, never its client id', async () => {
  await withLive('paw-clients-words-', async ({ live, next, advance }) => {
    assert.deepEqual(next(page, 'page', 0), {});
    assert.deepEqual(next(windowClient, 'window', 3000), {});
    const firstRequest = live.dispatch('context', { action: 'read' });
    const toPage = next(page, 'page');
    assert.ok(toPage.id);
    advance(10_000);
    await assert.rejects(firstRequest, (error) => {
      assert.equal(error.message, 'A Studio page stopped answering.');
      assert.equal(error.message.includes(page), false);
      return true;
    });

    const windowRequest = 'window-3333-cccc';
    assert.deepEqual(next(windowRequest, 'window', 0), {});
    const read = live.dispatch('context', { action: 'read' });
    const toWindow = next(windowRequest, 'window');
    assert.ok(toWindow.id);
    advance(10_000);
    await assert.rejects(read, (error) => {
      assert.equal(error.message, 'The desktop window stopped answering.');
      assert.equal(error.message.includes(windowRequest), false);
      return true;
    });
  });
});

test('the playing check asks every client while the agent status request follows the client used last', async () => {
  await withLive('paw-clients-playing-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page'), {});
    assert.deepEqual(next(windowClient, 'window', 0), {});
    const agentStatus = live.dispatch('transport', { action: 'status' });
    const toWindow = next(windowClient, 'window');
    assert.ok(toWindow.id, 'the agent status request goes to the window used last');
    assert.deepEqual(next(page, 'page'), {});
    assert.equal(live.reply({ id: toWindow.id, client: windowClient, result: { playing: false, comparing: false } }), true);
    assert.deepEqual(await agentStatus, { playing: false, comparing: false });

    const probe = live.dispatch('transport', { action: 'status' }, { all: true });
    const toPage = next(page, 'page');
    const toWindowAgain = next(windowClient, 'window');
    assert.ok(toPage.id && toWindowAgain.id, 'the playing check asks every active client');
    assert.equal(live.reply({ id: toPage.id, client: page, result: { playing: true, comparing: false } }), true);
    assert.equal(live.reply({ id: toWindowAgain.id, client: windowClient, result: { playing: false, comparing: false } }), true);
    const answers = await probe;
    assert.equal(Array.isArray(answers), true, 'every client reports back');
    assert.equal(answers.length, 2);
    assert.ok(answers.some((answer) => answer.ok && answer.result.playing === true), 'the page playing is present');
    assert.ok(answers.some((answer) => answer.ok && answer.result.playing === false), 'the window not playing is present');
  });
});

test('a client silent for ten minutes with nothing waiting is forgotten', async () => {
  await withLive('paw-clients-forget-', async ({ live, next, advance }) => {
    const firstPage = 'page-first-4444';
    const secondPage = 'page-second-5555';
    assert.deepEqual(next(firstPage, 'page'), {});
    advance(10);
    assert.deepEqual(next(secondPage, 'page'), {});
    advance(10 * 60 * 1000);
    assert.deepEqual(next(secondPage, 'page'), {}, 'polled first after the long silence');
    assert.deepEqual(next(firstPage, 'page'), {}, 'polled second after the long silence');
    const request = live.dispatch('transport', { action: 'status' });
    const delivered = next(firstPage, 'page');
    assert.ok(delivered.id, 'the forgotten page reconnected with a new connection order');
    assert.deepEqual(next(secondPage, 'page'), {});
    assert.equal(live.reply({ id: delivered.id, client: firstPage, result: { playing: false } }), true);
    assert.deepEqual(await request, { playing: false });
  });
});

test('a window writing while it polls is not asked to flush itself', async () => {
  await withLive('paw-clients-writer-', async ({ live, next, advance }) => {
    assert.deepEqual(next(page, 'page'), {});
    assert.deepEqual(next(windowClient, 'window'), {});
    const flush = live.dispatch('transport', { action: 'flush' }, { except: windowClient });
    assert.deepEqual(next(windowClient, 'window'), {}, 'the window is not given its own flush');
    const pageFlush = next(page, 'page');
    assert.ok(pageFlush.id);
    const early = await Promise.race([flush.then(() => 'done'), sleep(50).then(() => 'waiting')]);
    assert.equal(early, 'waiting', 'the write still waits for the other client');
    assert.equal(live.reply({ id: pageFlush.id, client: page, result: { saved: true } }), true);
    assert.deepEqual(await Promise.race([flush, sleep(1000).then(() => { throw new Error('the flush waited for the writing window'); })]), { saved: true });
  });
});

test('an answer from the wrong client is refused and leaves the request waiting', async () => {
  await withLive('paw-clients-wrong-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page', 3000), {});
    assert.deepEqual(next(windowClient, 'window', 0), {});
    const request = live.dispatch('context', { action: 'read' });
    const delivered = next(windowClient, 'window');
    assert.ok(delivered.id);
    assert.deepEqual(next(page, 'page'), {});
    assert.equal(live.reply({ id: delivered.id, client: page, result: { from: 'page' } }), false);
    assert.equal(live.reply({ id: delivered.id, result: { from: 'nobody' } }), false);
    let settled = false;
    request.then(() => { settled = true; }, () => { settled = true; });
    await sleep(20);
    assert.equal(settled, false, 'the wrong answers did not settle it');
    assert.equal(live.reply({ id: delivered.id, client: windowClient, result: { from: 'window' } }), true);
    assert.deepEqual(await request, { from: 'window' });
  });
});

test('an old page without a client is treated as a page and can answer without one', async () => {
  await withLive('paw-clients-legacy-', async ({ live, next, advance }) => {
    assert.deepEqual(live.next(), {});
    const request = live.dispatch('context', { action: 'read' });
    const delivered = live.next();
    assert.ok(delivered.id, 'the old page gets work');
    assert.equal(live.reply({ id: delivered.id, result: { from: 'old-page' } }), true);
    assert.deepEqual(await request, { from: 'old-page' });

    const legacyFlush = live.dispatch('transport', { action: 'flush' });
    const legacyFlushRequest = live.next();
    assert.ok(legacyFlushRequest.id, 'an old page still receives the pre-write flush with no writer id');
    assert.deepEqual(legacyFlushRequest.body, { action: 'flush' });
    assert.equal(live.reply({ id: legacyFlushRequest.id, result: { saved: true } }), true);
    assert.deepEqual(await legacyFlush, { saved: true });

    const newPage = 'page-new-3333';
    advance(10);
    assert.deepEqual(next(newPage, 'page'), {});
    const nextRequest = live.dispatch('transport', { action: 'status' });
    const toNew = next(newPage, 'page');
    assert.ok(toNew.id);
    assert.equal(live.reply({ id: toNew.id, result: { from: 'missing-client' } }), false, 'a missing client names only the old page');
    assert.equal(live.reply({ id: toNew.id, client: newPage, result: { from: 'new-page' } }), true);
    assert.deepEqual(await nextRequest, { from: 'new-page' });
  });
});

test('keepalive during a long compare keeps the request alive and never hands out queued work', async () => {
  await withLive('paw-clients-keepalive-', async ({ live, next, advance }) => {
    assert.deepEqual(next(page, 'page'), {});
    const assign = live.dispatch('compare', { action: 'assign', slot: 'B' });
    const delivered = next(page, 'page');
    assert.ok(delivered.id);
    assert.deepEqual(delivered.body, { action: 'assign', slot: 'B' });
    const status = live.dispatch('compare', { action: 'status' });
    for (let i = 0; i < 7; i += 1) {
      advance(2000);
      assert.deepEqual(next(page, 'page', undefined, true), {}, 'a keepalive never hands out work');
    }
    let settled = false;
    assign.then(() => { settled = true; }, () => { settled = true; });
    await sleep(50);
    assert.equal(settled, false, '14 s of keepalives kept the compare off the 10 s silence limit');
    assert.equal(live.reply({ id: delivered.id, client: page, result: { slot: 'B' } }), true);
    assert.deepEqual(await assign, { slot: 'B' });
    const queued = next(page, 'page');
    assert.ok(queued.id, 'the queued status is delivered after the compare answers');
    assert.deepEqual(queued.body, { action: 'status' });
    assert.equal(live.reply({ id: queued.id, client: page, result: { open: true } }), true);
    assert.deepEqual(await status, { open: true });
  });
});

test('a window writing over HTTP with X-pawmusic-Client does not wait for itself', async () => {
  const temp = await tempDir('paw-clients-write-');
  const engine = await makeStubEngine(join(temp, 'engine'));
  const song = await makeStubSong(join(temp, 'song'));
  const studio = await startStudio({ dataDir: join(temp, 'data'), engine, songs: [{ id: 'demo', dir: song }], python: process.execPath });
  try {
    const cookie = await dashboardCookie(studio.port);
    const key = JSON.parse(await readFile(join(studio.dataDir, 'window.json'), 'utf8')).key;
    const pageId = 'page-http-1111';
    const windowId = 'window-http-2222';
    const pageHeaders = { cookie, 'sec-fetch-site': 'same-origin' };
    const windowHeaders = { authorization: 'Window ' + key };
    const pollPage = async () => (await fetch(studio.base + '/api/session/next?client=' + pageId + '&kind=page', { headers: pageHeaders })).json();
    const pollWindow = async () => (await fetch(studio.base + '/api/session/next?client=' + windowId + '&kind=window', { headers: windowHeaders })).json();
    assert.deepEqual(await pollPage(), {});
    assert.deepEqual(await pollWindow(), {});

    let done = false;
    const write = fetch(studio.base + '/api/config', {
      method: 'POST',
      headers: { ...windowHeaders, 'content-type': 'application/json', 'x-pawmusic-client': windowId },
      body: JSON.stringify({ accent: 'blue' }),
    });
    write.then(() => { done = true; }, () => { done = true; });
    let flush = null;
    for (let i = 0; i < 40 && !flush?.id; i += 1) {
      const answer = await pollPage();
      if (answer.id) flush = answer;
      else await sleep(25);
    }
    assert.ok(flush?.id, 'the page receives the flush for the window write');
    assert.equal(flush.type, 'transport');
    assert.deepEqual(flush.body, { action: 'flush' });
    assert.deepEqual(await pollWindow(), {}, 'the window that is writing is not asked to flush itself');
    assert.equal(done, false, 'the write still waits for the page');
    const reply = await fetch(studio.base + '/api/session/reply', {
      method: 'POST',
      headers: { ...pageHeaders, 'content-type': 'application/json', 'x-pawmusic-client': pageId },
      body: JSON.stringify({ id: flush.id, client: pageId, result: { saved: true } }),
    }).then((response) => response.json());
    assert.equal(reply.accepted, true);
    const written = await Promise.race([
      write,
      sleep(3000).then(() => { throw new Error('the window write waited for itself'); }),
    ]);
    assert.equal(written.status, 200);
  } finally {
    await studio.close();
    await cleanup(temp);
  }
});

test('a page goodbye forgets it at once and stops a flush waiting for it', async () => {
  await withLive('paw-clients-goodbye-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page'), {});
    assert.deepEqual(next(windowClient, 'window'), {});
    const flush = live.dispatch('transport', { action: 'flush' });
    const pageFlush = next(page, 'page');
    const windowFlush = next(windowClient, 'window');
    assert.ok(pageFlush.id && windowFlush.id, 'both clients receive the flush');
    assert.equal(live.reply({ id: windowFlush.id, client: windowClient, result: { saved: true } }), true);
    let settled = false;
    flush.then(() => { settled = true; }, () => { settled = true; });
    await sleep(20);
    assert.equal(settled, false, 'the save waits for the page while it is still there');
    assert.equal(live.bye(page), true, 'the page goodbye is accepted');
    assert.deepEqual(await Promise.race([
      flush,
      sleep(200).then(() => { throw new Error('the save waited for the gone page'); }),
    ]), { saved: true }, 'the window save continues at once without the page');
    assert.equal(live.reply({ id: pageFlush.id, client: page, result: { saved: true } }), false, 'the gone page\'s late reply is refused');
    assert.equal(live.bye(page), false, 'the page is already gone');
  });
});

test('a window write continues at once when the only other client says goodbye', async () => {
  await withLive('paw-clients-goodbye-writer-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page'), {});
    assert.deepEqual(next(windowClient, 'window'), {});
    const flush = live.dispatch('transport', { action: 'flush' }, { except: windowClient });
    const pageFlush = next(page, 'page');
    assert.ok(pageFlush.id, 'only the page is asked to flush');
    assert.deepEqual(next(windowClient, 'window'), {}, 'the writing window is not asked');
    let settled = false;
    flush.then(() => { settled = true; }, () => { settled = true; });
    await sleep(20);
    assert.equal(settled, false, 'the write waits for the page while it is still there');
    assert.equal(live.bye(page), true);
    assert.equal(await Promise.race([
      flush,
      sleep(200).then(() => { throw new Error('the window write waited after the page goodbye'); }),
    ]), undefined, 'a gone page does not hold the save');
  });
});

test('a request waiting on a page that says goodbye fails at once', async () => {
  await withLive('paw-clients-goodbye-gone-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page'), {});
    const request = live.dispatch('context', { action: 'read' });
    const delivered = next(page, 'page');
    assert.ok(delivered.id, 'the page received the read');
    let settled = false;
    request.then(() => { settled = true; }, () => { settled = true; });
    await sleep(20);
    assert.equal(settled, false, 'the read waits while the page is still there');
    assert.equal(live.bye(page), true);
    await assert.rejects(request, (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'control_failed');
      assert.equal(error.message, 'A Studio page stopped answering.');
      assert.equal(error.message.includes(page), false, 'the message does not carry the client id');
      return true;
    });
    assert.equal(live.reply({ id: delivered.id, client: page, result: {} }), false);
  });
});

test('a page goodbye signs off only that page, never the window or another page', async () => {
  await withLive('paw-clients-goodbye-own-', async ({ live, next }) => {
    const other = 'page-other-3333';
    assert.deepEqual(next(page, 'page'), {});
    assert.deepEqual(next(other, 'page'), {});
    assert.deepEqual(next(windowClient, 'window'), {});
    assert.equal(live.bye(windowClient), false, 'a page goodbye cannot sign off the desktop window');
    assert.equal(live.bye(''), false, 'the legacy page has no id to sign off');
    assert.equal(live.bye('short'), false, 'an invalid client id signs off nobody');
    assert.equal(live.bye(page, other), false, 'a page can only sign off the client id it polled with');
    const status = live.dispatch('transport', { action: 'status' });
    const toWindow = next(windowClient, 'window');
    assert.ok(toWindow.id, 'the window still receives work');
    assert.equal(live.reply({ id: toWindow.id, client: windowClient, result: { playing: false } }), true);
    assert.deepEqual(await status, { playing: false });
    assert.equal(live.bye(page), true);
    assert.equal(live.bye(page), false, 'a repeated goodbye is harmless');
    const flush = live.dispatch('transport', { action: 'flush' });
    const otherFlush = next(other, 'page');
    const windowFlush = next(windowClient, 'window');
    assert.ok(otherFlush.id, 'the other page still receives work');
    assert.ok(windowFlush.id, 'the window still receives work');
    assert.equal(live.reply({ id: otherFlush.id, client: other, result: { saved: true } }), true);
    assert.equal(live.reply({ id: windowFlush.id, client: windowClient, result: { saved: true } }), true);
    assert.deepEqual(await flush, { saved: true });
  });
});

test('a reload signs off the old page load without forgetting the new one', async () => {
  await withLive('paw-clients-goodbye-reload-', async ({ live, next, advance }) => {
    const oldLoad = 'page-load-old-4444';
    const newLoad = 'page-load-new-5555';
    assert.deepEqual(next(oldLoad, 'page'), {});
    advance(10);
    assert.deepEqual(next(newLoad, 'page'), {});
    assert.equal(live.bye(oldLoad), true);
    const request = live.dispatch('transport', { action: 'status' });
    const delivered = next(newLoad, 'page');
    assert.ok(delivered.id, 'the new load is still signed on after the old load goodbye');
    assert.equal(live.reply({ id: delivered.id, client: newLoad, result: { playing: false } }), true);
    assert.deepEqual(await request, { playing: false });
  });
});

test('a page that said goodbye can sign on again after a back/forward restore', async () => {
  await withLive('paw-clients-goodbye-back-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page'), {});
    assert.equal(live.bye(page), true);
    assert.deepEqual(next(page, 'page'), {}, 'the restored page signs on with the same client id');
    const request = live.dispatch('transport', { action: 'status' });
    const delivered = next(page, 'page');
    assert.ok(delivered.id, 'the restored page receives work again');
    assert.equal(live.reply({ id: delivered.id, client: page, result: { playing: false } }), true);
    assert.deepEqual(await request, { playing: false });
  });
});

test('a page signs off over HTTP with its cookie, and no other client can be signed off through it', async () => {
  const temp = await tempDir('paw-clients-goodbye-http-');
  const engine = await makeStubEngine(join(temp, 'engine'));
  const song = await makeStubSong(join(temp, 'song'));
  const studio = await startStudio({ dataDir: join(temp, 'data'), engine, songs: [{ id: 'demo', dir: song }], python: process.execPath });
  try {
    const cookie = await dashboardCookie(studio.port);
    const key = JSON.parse(await readFile(join(studio.dataDir, 'window.json'), 'utf8')).key;
    const pageId = 'page-http-bye-1111';
    const windowId = 'window-http-bye-2222';
    const pageHeaders = { cookie, 'sec-fetch-site': 'same-origin' };
    const windowHeaders = { authorization: 'Window ' + key };
    const pollPage = async () => (await fetch(studio.base + '/api/session/next?client=' + pageId + '&kind=page', { headers: pageHeaders })).json();
    const pollWindow = async () => (await fetch(studio.base + '/api/session/next?client=' + windowId + '&kind=window', { headers: windowHeaders })).json();
    assert.deepEqual(await pollPage(), {});
    assert.deepEqual(await pollWindow(), {});
    const bye = (body, headers) => fetch(studio.base + '/api/session/bye', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const ownHeaders = { ...pageHeaders, 'x-pawmusic-client': pageId };
    const wrongWindow = await bye({ client: windowId }, { ...pageHeaders, 'x-pawmusic-client': windowId });
    assert.equal(wrongWindow.status, 200);
    assert.deepEqual(await wrongWindow.json(), { accepted: false }, 'a page cookie does not sign off the window');
    const missing = await bye({}, ownHeaders);
    assert.equal(missing.status, 200);
    assert.deepEqual(await missing.json(), { accepted: false });
    const noHeader = await bye({ client: pageId }, pageHeaders);
    assert.equal(noHeader.status, 200);
    assert.deepEqual(await noHeader.json(), { accepted: false }, 'a goodbye without its client header signs off nobody');
    const otherHeader = await bye({ client: pageId }, { ...pageHeaders, 'x-pawmusic-client': 'page-other-9999' });
    assert.equal(otherHeader.status, 200);
    assert.deepEqual(await otherHeader.json(), { accepted: false }, 'a page cannot sign off another client id');
    const noAuth = await bye({ client: pageId }, { 'x-pawmusic-client': pageId });
    assert.equal(noAuth.status, 401, 'a page goodbye needs the page sign-in');
    const signed = await bye({ client: pageId }, ownHeaders);
    assert.equal(signed.status, 200);
    assert.deepEqual(await signed.json(), { accepted: true });
    const write = studio.fetch(studio.base + '/api/config', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accent: 'blue' }),
    });
    const windowFlush = await pollWindow();
    assert.ok(windowFlush.id, 'the window still receives the pre-write flush');
    assert.deepEqual(windowFlush.body, { action: 'flush' });
    const reply = await fetch(studio.base + '/api/session/reply', {
      method: 'POST', headers: { ...windowHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ id: windowFlush.id, client: windowId, result: { saved: true } }),
    }).then((response) => response.json());
    assert.equal(reply.accepted, true);
    const written = await Promise.race([
      write,
      sleep(2000).then(() => { throw new Error('the agent write waited for the signed-off page'); }),
    ]);
    assert.equal(written.status, 200, 'the page was forgotten at once over HTTP');
  } finally {
    await studio.close();
    await cleanup(temp);
  }
});

test('the window signs itself off with its own sign-in, never a page, and a page never the window', async () => {
  await withLive('paw-clients-window-bye-', async ({ live, next }) => {
    assert.deepEqual(next(page, 'page'), {});
    assert.deepEqual(next(windowClient, 'window'), {});
    assert.equal(live.bye(windowClient, windowClient), false, 'a page cannot sign off the window');
    assert.equal(live.bye(page, page, true), false, 'the window cannot sign off a page');
    assert.equal(live.bye(windowClient, page, true), false, 'body and header must name the same client');
    assert.equal(live.bye(windowClient, '', true), false, 'the header is needed');
    const request = live.dispatch('context', { action: 'read' });
    const delivered = next(windowClient, 'window');
    assert.ok(delivered.id, 'the window received the read');
    assert.equal(live.bye(windowClient, windowClient, true), true, 'the window goodbye is accepted');
    await assert.rejects(Promise.race([request, sleep(200).then(() => { throw new Error('the read waited for the gone window'); })]), /The desktop window stopped answering\./);
    assert.equal(live.bye(windowClient, windowClient, true), false, 'a repeated goodbye is harmless');
    const flush = live.dispatch('transport', { action: 'flush' });
    const pageFlush = next(page, 'page');
    assert.ok(pageFlush.id, 'the page still receives work');
    assert.equal(live.reply({ id: pageFlush.id, client: page, result: { saved: true } }), true);
    assert.deepEqual(await flush, { saved: true });
  });
});

test('after the window signs off over HTTP, the next save by another program does not wait for it', async () => {
  const temp = await tempDir('paw-clients-window-bye-http-');
  const engine = await makeStubEngine(join(temp, 'engine'));
  const song = await makeStubSong(join(temp, 'song'));
  const studio = await startStudio({ dataDir: join(temp, 'data'), engine, songs: [{ id: 'demo', dir: song }], python: process.execPath });
  try {
    const cookie = await dashboardCookie(studio.port);
    const key = JSON.parse(await readFile(join(studio.dataDir, 'window.json'), 'utf8')).key;
    const pageId = 'page-http-bye-3333';
    const windowId = 'window-http-bye-4444';
    const pageHeaders = { cookie, 'sec-fetch-site': 'same-origin' };
    const windowHeaders = { authorization: 'Window ' + key };
    const pollPage = async () => (await fetch(studio.base + '/api/session/next?client=' + pageId + '&kind=page', { headers: pageHeaders })).json();
    const pollWindow = async () => (await fetch(studio.base + '/api/session/next?client=' + windowId + '&kind=window', { headers: windowHeaders })).json();
    const bye = async (client, headers) => (await fetch(studio.base + '/api/session/bye', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-pawmusic-client': client }, body: JSON.stringify({ client }),
    })).json();
    assert.deepEqual(await pollPage(), {});
    assert.deepEqual(await pollWindow(), {});
    assert.deepEqual(await bye(windowId, pageHeaders), { accepted: false }, 'a page sign-in does not sign off the window');
    assert.deepEqual(await bye(pageId, windowHeaders), { accepted: false }, 'the window sign-in does not sign off a page');
    assert.deepEqual(await bye(pageId, pageHeaders), { accepted: true });
    assert.deepEqual(await bye(windowId, windowHeaders), { accepted: true }, 'the window signs itself off');
    const from = Date.now();
    const written = await studio.fetch(studio.base + '/api/config', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accent: 'blue' }),
    });
    const took = Date.now() - from;
    assert.equal(written.status, 200);
    assert.ok(took < 3000, 'the save waited ' + took + ' ms');
  } finally {
    await studio.close();
    await cleanup(temp);
  }
});

const onScreen = { visible: '1', song: 'demo' };
const hidden = { visible: '0', song: 'demo' };
const elsewhere = { visible: '1', song: 'other' };
const silent = {};

for (const [name, pageState, windowState, usedLast, id, expected] of [
  ['the window is minimised and a visible page has the song', onScreen, hidden, 'window', 'demo', 'page'],
  ['the window is minimised and no song is named', onScreen, hidden, 'window', '', 'page'],
  ['the page is in the background and the window is on screen', hidden, onScreen, 'page', 'demo', 'window'],
  ['both are on screen and the window was used last', onScreen, onScreen, 'window', 'demo', 'window'],
  ['both are on screen and the page was used last', onScreen, onScreen, 'page', 'demo', 'page'],
  ['both are hidden', hidden, hidden, 'window', 'demo', 'window'],
  ['the song is open only in the client that was not used last', onScreen, elsewhere, 'window', 'demo', 'page'],
  ['a visible client with another song beats a hidden one with it', elsewhere, hidden, 'window', 'demo', 'page'],
  ['a silent window loses to a visible page with the song', onScreen, silent, 'window', 'demo', 'page'],
  ['a silent window loses to a visible page when no song is named', onScreen, silent, 'window', '', 'page'],
  ['a silent window is not taken for a hidden one', hidden, silent, 'page', 'demo', 'window'],
  ['a page on screen with another song is preferred to a window that says nothing', elsewhere, silent, 'window', 'demo', 'page'],
  ['a silent window used last beats a hidden page', hidden, silent, 'window', 'demo', 'window'],
]) {
  test('who is asked: ' + name, async () => {
    await withLive('paw-clients-screen-', async ({ live }) => {
      const poll = (client, kind, said, idle) => live.next({ client, kind, idle, ...said });
      poll(page, 'page', pageState, usedLast === 'page' ? 0 : 3000);
      poll(windowClient, 'window', windowState, usedLast === 'window' ? 0 : 3000);
      const read = live.dispatch('context', { action: 'read', id });
      const got = { page: poll(page, 'page', pageState), window: poll(windowClient, 'window', windowState) };
      assert.deepEqual(Object.keys(got).filter((key) => got[key].id), [expected]);
      live.reply({ id: got[expected].id, client: expected === 'page' ? page : windowClient, result: {} });
      await read;
    });
  });
}

test('the only client is asked even while it is hidden', async () => {
  await withLive('paw-clients-alone-', async ({ live }) => {
    live.next({ client: page, kind: 'page', ...hidden });
    const read = live.dispatch('context', { action: 'read', id: 'demo' });
    const got = live.next({ client: page, kind: 'page', ...hidden });
    assert.ok(got.id);
    live.reply({ id: got.id, client: page, result: {} });
    await read;
  });
});

test('a hidden window still gets flush, pause and stop, and the answer comes from the client on screen', async () => {
  await withLive('paw-clients-hidden-', async ({ live }) => {
    const poll = (client, kind, said, idle) => live.next({ client, kind, idle, ...said });
    poll(page, 'page', onScreen, 3000);
    poll(windowClient, 'window', hidden, 0);
    for (const action of ['flush', 'pause', 'stop']) {
      const request = live.dispatch('transport', { action });
      const toPage = poll(page, 'page', onScreen);
      const toWindow = poll(windowClient, 'window', hidden);
      assert.ok(toPage.id && toWindow.id, 'both get ' + action);
      live.reply({ id: toPage.id, client: page, result: { saved: true, by: 'page' } });
      live.reply({ id: toWindow.id, client: windowClient, result: { saved: true, by: 'window' } });
      const answer = await request;
      if (action !== 'flush') assert.equal(answer.by, 'page', action);
    }
  });
});

test('over HTTP the poll says who is on screen', async () => {
  const temp = await tempDir('paw-clients-screen-http-');
  const engine = await makeStubEngine(join(temp, 'engine'));
  const song = await makeStubSong(join(temp, 'song'));
  const studio = await startStudio({ dataDir: join(temp, 'data'), engine, songs: [{ id: 'demo', dir: song }], python: process.execPath });
  try {
    const cookie = await dashboardCookie(studio.port);
    const key = JSON.parse(await readFile(join(studio.dataDir, 'window.json'), 'utf8')).key;
    const poll = async (query, headers) => (await fetch(studio.base + '/api/session/next?' + query, { headers })).json();
    const pollPage = () => poll('client=page-http-1111&kind=page&idle=5000&visible=1&song=demo', { cookie, 'sec-fetch-site': 'same-origin' });
    const pollWindow = () => poll('client=window-http-2222&kind=window&idle=0&visible=0&song=demo', { authorization: 'Window ' + key });
    await pollPage();
    await pollWindow();
    const read = studio.fetch(studio.base + '/api/context?id=demo');
    let asked = {};
    for (let i = 0; i < 40 && !asked.id; i += 1) {
      assert.deepEqual(await pollWindow(), {}, 'the minimised window is not asked');
      asked = await pollPage();
      if (!asked.id) await sleep(25);
    }
    assert.equal(asked.type, 'context');
    await fetch(studio.base + '/api/session/reply', {
      method: 'POST', headers: { cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ id: asked.id, client: 'page-http-1111', result: { tab: { tab: 'x', visible: true } } }),
    });
    assert.equal((await (await read).json()).tab.visible, true);
  } finally {
    await studio.close();
    await cleanup(temp);
  }
});
