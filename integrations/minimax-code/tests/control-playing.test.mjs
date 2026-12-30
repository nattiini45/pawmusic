// Studio's own "is anything playing" check before measuring asks every client, not only the one used last.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, dashboardCookie, findPython, makeSong, repoRoot, startStudio, tempDir } from './_harness.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Includes cold project creation and two local client connections on shared runners.
test('the playing check before measuring asks every client while the agent status request uses the used-last one', { timeout: 120000 }, async () => {
  const temp = await tempDir('paw-control-playing-');
  const dir = join(temp, 'song');
  const python = findPython();
  try {
    await makeSong({ python, root: dir, bars: 2, tracks: [
      { id: 'keys', engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, notes: [{ beat: 0, dur: 1, pitch: 60, vel: 100 }] },
    ] });
    const studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
    let listening = true;
    const pageId = 'page-probe-1111';
    const windowId = 'window-probe-2222';
    const cookie = await dashboardCookie(studio.port);
    const key = JSON.parse(await readFile(join(studio.dataDir, 'window.json'), 'utf8')).key;
    const pageHeaders = { cookie, 'sec-fetch-site': 'same-origin' };
    const windowHeaders = { authorization: 'Window ' + key };
    const poll = async (headers, query) => {
      const response = await fetch(studio.base + '/api/session/next?' + query, { headers }).catch(() => null);
      return response?.json().catch(() => null) ?? null;
    };
    const reply = async (headers, client, body) => {
      await fetch(studio.base + '/api/session/reply', {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ client, ...body }),
      }).catch(() => undefined);
    };
    const loop = async (headers, query, client, playing) => {
      while (listening) {
        const request = await poll(headers, query);
        if (request?.id) await reply(headers, client, { id: request.id, result: { playing, comparing: false } });
        await sleep(50);
      }
    };
    const pageLoop = loop(pageHeaders, 'client=' + pageId + '&kind=page&idle=3000', pageId, true);
    const windowLoop = loop(windowHeaders, 'client=' + windowId + '&kind=window&idle=0', windowId, false);
    try {
      await sleep(250);
      const status = await studio.fetch(studio.base + '/api/transport', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }),
      }).then((response) => response.json());
      assert.equal(status.playing, false, 'the agent status request still asks the window used last');
      await studio.fetch(studio.base + '/api/song?id=demo');
      await sleep(5000);
      assert.equal(studio.entries.filter((entry) => entry.message === 'studio.prepare.started').length, 0,
        'the page playing keeps the measurement from starting despite the used-last window not playing');
    } finally {
      listening = false;
      await Promise.allSettled([pageLoop, windowLoop]);
      await studio.close();
    }
  } finally {
    await cleanup(temp);
  }
});
