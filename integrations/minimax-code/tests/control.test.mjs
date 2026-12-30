import assert from 'node:assert/strict';
import test from 'node:test';
import { dashboard } from '../miniapp/node/control.mjs';
import { cleanup, tempDir } from './_harness.mjs';

test('a dashboard busy with a long compare command still receives the next one; with no dashboard the call stays headless', async () => {
  const real = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  const dir = await tempDir('paw-control-');
  const live = dashboard(dir);
  try {
    live.next();
    const answer = async () => {
      const delivered = live.next();
      assert.ok(delivered.id, 'the dashboard receives the command');
      return delivered;
    };
    const assign = live.dispatch('compare', { action: 'assign', slot: 'B' });
    assign?.catch(() => {});
    assert.ok(assign);
    const busy = await answer();
    for (let i = 0; i < 4; i++) {
      now += 2000;
      assert.deepEqual(live.next(true), {}, 'a keepalive delivers nothing');
    }
    const status = live.dispatch('compare', { action: 'status' });
    status?.catch(() => {});
    assert.ok(status, 'a command sent while the dashboard renders waits for it');
    assert.equal(live.reply({ id: busy.id, result: { slot: 'B' } }), true);
    assert.deepEqual(await assign, { slot: 'B' });
    const queued = await answer();
    assert.equal(live.reply({ id: queued.id, result: { open: true } }), true);
    await status;
    const switched = live.dispatch('compare', { action: 'switch', ref: 'current' });
    switched?.catch(() => {});
    assert.ok(switched, 'the next command goes to the open comparison, not to saved state');
    const delivered = await answer();
    assert.equal(live.reply({ id: delivered.id, result: { slot: 'A' } }), true);
    assert.deepEqual(await switched, { slot: 'A' });
    now += 6000;
    assert.equal(live.dispatch('compare', { action: 'status' }), null, 'without a dashboard the headless path answers');

    // The tab closes while it renders: no keepalives arrive, so other callers go headless after 5 s.
    live.next();
    const orphan = live.dispatch('compare', { action: 'assign', slot: 'C' });
    orphan?.catch(() => {});
    assert.ok((await answer()).id);
    now += 6000;
    assert.equal(live.dispatch('transport', { action: 'flush' }), null, 'agent writes are not held by a vanished dashboard');
  } finally {
    Date.now = real;
    await live.close();
    await cleanup(dir);
  }
});

test('a late visible page cannot let a selection through as unambiguous', async () => {
  const dir = await tempDir('paw-control-');
  const live = dashboard(dir);
  const primary = { client: 'foreground-tab', kind: 'page', visible: '1', idle: '0' };
  const peer = { client: 'background-tab', kind: 'page', visible: '1', idle: '1000' };
  const visible = { visible: true, focused: true };
  const view = { tab: visible, passage: { track: 'keys' }, ambiguity: [] };
  const read = async (result, change) => {
    live.next(primary);
    const pending = live.dispatch('context', { action: 'read', id: 'demo' });
    const target = live.next(primary);
    assert.ok(target.id);
    change?.();
    assert.equal(live.reply({ client: primary.client, id: target.id, result }), true);
    return pending;
  };
  try {
    live.next({ client: 'window-watcher', kind: 'window', visible: '1', idle: '2000' });
    live.next({ ...peer, visible: '0' });
    assert.deepEqual(await read(view), view, 'hidden tabs and the window watcher do not count as extra visible pages');
    assert.deepEqual((await read(view, () => live.next(peer))).ambiguity, ['another-studio-tab'], 'a page arrived during the read');
    assert.deepEqual((await read(view)).ambiguity, ['another-studio-tab'], 'the second visible page did not answer');
    const chosen = { ...view, otherTabs: [{ visible: true, focused: false }] };
    assert.deepEqual(await read(chosen), chosen, 'the dashboard accounted for both pages and only one has focus');
    const busy = { ...view, ambiguity: ['unsaved-notes', 'another-studio-tab'] };
    assert.deepEqual(await read(busy), busy, 'do not lose or duplicate existing refusal reasons');
    assert.deepEqual((await read(view, () => live.bye(peer.client, peer.client))).ambiguity, ['another-studio-tab']);
    assert.deepEqual(await read(view), view, 'a new read succeeds after closing the other page');
  } finally {
    await live.close();
    await cleanup(dir);
  }
});
