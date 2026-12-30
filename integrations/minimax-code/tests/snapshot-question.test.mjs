// A save through the real connector can trigger one question, routed through the host's own surface.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { findPython, pluginRoot, repoRoot } from './_harness.mjs';
import { createQuestions } from '../miniapp/node/snapshot-question.mjs';

const QUESTION = 'The bass still dips before the Chorus, but the pad is back up. What was the dip doing for you?';

// Made-up songs built with pawmusic's own song API; the last musical edit is left for the connector to save.
const SETUP = `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import test_snapshot_lessons as t
import project
root, kind = Path(sys.argv[2]), sys.argv[3]
if kind == "alder":
    s = t.alder(root)
else:
    s = t.Song(root)
    project.branch(root, "alt-a")
    project.update_track(root, "bass", automation={"gain_db": [[3.5, 0.0], [3.75, -6.0], [4.0, 0.0]]})
    project.update_track(root, "pad", gain_db=-4.0)
    s.save("A")
    project.checkout(root, "main")
    project.branch(root, "alt-b")
    project.update_track(root, "pad", pan=0.3)
    s.save("B")
    project.checkout(root, "alt-a")
s.notes("keys", [(b, 0.5, 67, 72) for b in range(0, 32, 4)])
`;

function makeSong(python, dir, kind) {
  const run = spawnSync(python, ['-B', '-c', SETUP, join(repoRoot, 'workflows', 'snapshot-lessons'), dir, kind], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
}

function connector(dataDir, env = {}) {
  const child = spawn(process.execPath, [join(pluginRoot, 'miniapp', 'node', 'pawmusic-mcp.mjs')], {
    env: { ...process.env, PAWMUSIC_STUDIO_DATA: dataDir, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const pending = new Map();
  const seen = [];
  const all = [];
  let onRequest = () => undefined;
  let buffer = '';
  let next = 1;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      all.push(message);
      if (message.method) {
        seen.push(message);
        const reply = onRequest(message);
        if (reply !== undefined && message.id !== undefined) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }) + '\n');
      } else if (pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });
  child.stderr.resume();
  return {
    seen,
    all,
    write(message) { child.stdin.write(JSON.stringify(message) + '\n'); },
    answer(handler) { onRequest = handler; },
    request(method, params) {
      const id = next++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    async save(songId, message) {
      const reply = await this.request('tools/call', { name: 'studio_snapshot', arguments: { songId, message } });
      assert.equal(reply.result.isError, false, reply.result.content[0].text);
      return JSON.parse(reply.result.content[0].text);
    },
    close() {
      child.stdin.end();
      return new Promise((resolve) => child.on('close', resolve));
    },
  };
}

async function session({ kind = 'alder', capabilities = {}, clientName = 'test-host', env, engine = repoRoot, python = findPython() } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pawmusic-question-'));
  const dir = join(base, 'song');
  makeSong(findPython(), dir, kind);
  const dataDir = join(base, 'data');
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ engine, python, songs: [{ id: 'demo', dir }] }) + '\n');
  const mcp = connector(dataDir, env);
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities, clientInfo: { name: clientName, version: '1' } });
  return { mcp, dir, async close() { await mcp.close(); await rm(base, { recursive: true, force: true }); } };
}

const elicitations = (mcp) => mcp.seen.filter((m) => m.method === 'elicitation/create');

function editKeys(dir, pitch) {
  const run = spawnSync(findPython(), ['-B', '-c', `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import test_snapshot_lessons as t
t.write_notes(Path(sys.argv[2]) / "midi/keys.mid", [(b, 0.5, int(sys.argv[3]), 72) for b in range(0, 32, 4)])
`, join(repoRoot, 'workflows', 'snapshot-lessons'), dir, String(pitch)], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
}

test('a host with a question form asks once and the reply comes back with the save', { timeout: 240000 }, async () => {
  const s = await session({ capabilities: { elicitation: {} } });
  try {
    s.mcp.answer((m) => m.method === 'elicitation/create'
      ? { result: { action: 'accept', content: { purpose: 'Makes the Chorus land harder', words: 'a breath before the hit' } } } : undefined);
    const saved = await s.mcp.save('demo', 'Keys up a tone');
    const asked = elicitations(s.mcp);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].params.message, QUESTION);
    assert.deepEqual(asked[0].params.requestedSchema.properties.purpose.enum,
      ['Makes the Chorus land harder', 'Clears room for another part', 'Not on purpose', 'Skip'],
      'at most four choices, so hosts such as Hermes show them as choices');
    assert.equal(asked[0].params.requestedSchema.properties.words.title, 'Something else, in your words',
      'optional comes from the schema; hosts add their own "optional" marker');
    assert.equal(asked[0].params.requestedSchema.required, undefined, 'answering must be optional');
    const q = saved.checkpoint_question;
    assert.equal(q.outcome, 'answered');
    assert.deepEqual(q.answer, { choice: 'Makes the Chorus land harder', words: 'a breath before the hit' });
    assert.equal(q.ask_the_person, undefined, 'never a second prompt');
    assert.match(q.note, /Do not ask it again/);
    assert.equal(q.evidence.edit.track, 'bass');

    const again = await s.mcp.save('demo', 'Keys up a tone');
    assert.equal(again.commit, saved.commit);
    assert.equal(again.checkpoint_question, undefined);
    editKeys(s.dir, 69);
    const later = await s.mcp.save('demo', 'Keys up again');
    assert.notEqual(later.commit, saved.commit);
    assert.equal(later.checkpoint_question, undefined, 'the same question is not asked twice');
    assert.equal(elicitations(s.mcp).length, 1);
  } finally {
    await s.close();
  }
});

test('without a question capability the question travels in the result for the agent to ask', { timeout: 240000 }, async () => {
  const s = await session();
  try {
    const listed = await s.mcp.request('tools/list', {});
    const tool = listed.result.tools.find((item) => item.name === 'studio_snapshot');
    assert.match(tool.description, /checkpoint_question/);
    const saved = await s.mcp.save('demo', 'Keys up a tone');
    assert.equal(elicitations(s.mcp).length, 0);
    const q = saved.checkpoint_question;
    assert.equal(q.ask_the_person.question, QUESTION);
    assert.deepEqual(q.ask_the_person.options.map((o) => o.label), ['Makes the Chorus land harder', 'Clears room for another part', 'Not on purpose']);
    assert.equal(q.ask_the_person.skip, 'Skip');
    assert.match(q.how, /own question tool/);
    assert.match(q.how, /If no person is present, do not ask/);
    assert.equal(q.outcome, undefined);
  } finally {
    await s.close();
  }
});

test('a host known to decline forms unseen gets the question in the result instead', { timeout: 240000 }, async () => {
  const s = await session({ capabilities: { elicitation: {} }, clientName: 'codex-mcp-client' });
  try {
    const saved = await s.mcp.save('demo', 'Keys up a tone');
    assert.equal(elicitations(s.mcp).length, 0);
    assert.equal(saved.checkpoint_question.ask_the_person.question, QUESTION);
  } finally {
    await s.close();
  }
});

test('a declined or unanswered question ends questions for that song and the save still returns', { timeout: 240000 }, async () => {
  const declined = await session({ capabilities: { elicitation: {} } });
  try {
    declined.mcp.answer((m) => (m.method === 'elicitation/create' ? { result: { action: 'decline' } } : undefined));
    const saved = await declined.mcp.save('demo', 'Keys up a tone');
    assert.equal(saved.checkpoint_question.outcome, 'declined');
    assert.match(saved.checkpoint_question.note, /says nothing about the music/);
    assert.equal(saved.checkpoint_question.answer, undefined);
  } finally {
    await declined.close();
  }
  const silent = await session({ capabilities: { elicitation: {} }, env: { PAWMUSIC_QUESTION_TIMEOUT_MS: '20000' } });
  try {
    const saved = await silent.mcp.save('demo', 'Keys up a tone');
    assert.equal(saved.checkpoint_question.outcome, 'no answer');
    const cancelled = silent.mcp.seen.filter((m) => m.method === 'notifications/cancelled');
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].params.requestId, elicitations(silent.mcp)[0].id);
    const late = elicitations(silent.mcp)[0].id;
    silent.mcp.write({ jsonrpc: '2.0', id: late, result: { action: 'accept', content: { purpose: 'Not on purpose' } } });
    await silent.mcp.request('ping', {});
    assert.deepEqual(silent.mcp.all.filter((m) => m.id === late && m.error), [], 'a late reply is dropped, never answered');
  } finally {
    await silent.close();
  }
});

test('a host that interrupts the save keeps the commit and gets no second prompt', { timeout: 240000 }, async () => {
  const s = await session({ capabilities: { elicitation: {} } });
  try {
    let form;
    const opened = new Promise((resolve) => s.mcp.answer((m) => { if (m.method === 'elicitation/create') { form = m; resolve(); } }));
    s.mcp.write({ jsonrpc: '2.0', id: 'save-1', method: 'tools/call', params: { name: 'studio_snapshot', arguments: { songId: 'demo', message: 'Keys up a tone' } } });
    await opened;
    s.mcp.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'save-1', reason: 'Request timed out' } });
    await s.mcp.request('ping', {});
    await s.mcp.request('ping', {});
    const cancelled = s.mcp.seen.filter((m) => m.method === 'notifications/cancelled');
    assert.deepEqual(cancelled.map((m) => m.params.requestId), [form.id], 'the open form is withdrawn');
    assert.deepEqual(s.mcp.all.filter((m) => m.id === 'save-1'), [], 'no reply to a cancelled call');
    const log = spawnSync('git', ['-C', s.dir, 'log', '-1', '--format=%s'], { encoding: 'utf8' });
    assert.equal(log.stdout.trim(), 'Keys up a tone', 'the save itself is committed');
    editKeys(s.dir, 69);
    const again = await s.mcp.save('demo', 'Keys up again');
    assert.equal(again.checkpoint_question, undefined);
    assert.equal(elicitations(s.mcp).length, 1, 'never a second prompt');
  } finally {
    await s.close();
  }
});

test('a host cancel withdraws the form for a padded song id too', { timeout: 240000 }, async () => {
  const s = await session({ capabilities: { elicitation: {} } });
  try {
    let form;
    const opened = new Promise((resolve) => s.mcp.answer((m) => { if (m.method === 'elicitation/create') { form = m; resolve(); } }));
    s.mcp.write({ jsonrpc: '2.0', id: 'save-1', method: 'tools/call', params: { name: 'studio_snapshot', arguments: { songId: ' demo ', message: 'Keys up a tone' } } });
    await opened;
    s.mcp.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'save-1', reason: 'Request timed out' } });
    await s.mcp.request('ping', {});
    await s.mcp.request('ping', {});
    assert.deepEqual(s.mcp.seen.filter((m) => m.method === 'notifications/cancelled').map((m) => m.params.requestId), [form.id]);
    assert.deepEqual(s.mcp.all.filter((m) => m.id === 'save-1'), []);
  } finally {
    await s.close();
  }
});

// A python that runs the real check, then holds its answer back once, so a newer save can land meanwhile.
async function slowCheckPython(base) {
  const marks = join(base, 'marks.txt');
  const python = join(base, 'python');
  await writeFile(python, `#!/bin/sh
case "$*" in *--checkpoint*)
  out=$("${findPython()}" "$@"); code=$?
  if [ ! -f "${marks}" ]; then echo computed > "${marks}"; sleep 6; fi
  printf '%s' "$out"; exit $code;;
esac
exec "${findPython()}" "$@"
`);
  chmodSync(python, 0o755);
  return { python, computed: () => { try { return readFileSync(marks, 'utf8').includes('computed'); } catch { return false; } } };
}

test('a save superseded during its check asks nothing stale through the real connector', { timeout: 240000, skip: process.platform === 'win32' && 'uses a POSIX shell wrapper' }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'pawmusic-overlap-'));
  const slow = await slowCheckPython(base);
  const s = await session({ capabilities: { elicitation: {} }, python: slow.python });
  try {
    s.mcp.answer((m) => (m.method === 'elicitation/create' ? { result: { action: 'accept', content: { purpose: 'Not on purpose' } } } : undefined));
    const first = s.mcp.request('tools/call', { name: 'studio_snapshot', arguments: { songId: 'demo', message: 'Keys up a tone' } });
    while (!slow.computed()) await new Promise((resolve) => setTimeout(resolve, 100));
    const run = spawnSync(findPython(), ['-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import project; from pathlib import Path; project.update_track(Path(sys.argv[2]), "bass", automation={"gain_db": []})',
      join(repoRoot, 'Tools'), s.dir], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const newer = await s.mcp.save('demo', 'Bass dip out');
    const older = JSON.parse((await first).result.content[0].text);
    assert.equal(elicitations(s.mcp).length, 0, 'the bass no longer dips, so nothing may ask about it');
    assert.equal(older.checkpoint_question, undefined);
    assert.equal(newer.checkpoint_question, undefined);
    const log = spawnSync('git', ['-C', s.dir, 'log', '-2', '--format=%s'], { encoding: 'utf8' });
    assert.deepEqual(log.stdout.trim().split('\n'), ['Bass dip out', 'Keys up a tone'], 'both saves are committed');
  } finally {
    await s.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('an engine without the snapshot script saves normally and runs nothing extra', { timeout: 240000, skip: process.platform === 'win32' && 'uses a POSIX shell wrapper' }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'pawmusic-core-'));
  const engine = join(base, 'engine');
  await mkdir(engine);
  for (const entry of readdirSync(repoRoot)) {
    if (entry !== 'workflows' && entry !== '.git') symlinkSync(join(repoRoot, entry), join(engine, entry));
  }
  const calls = join(base, 'calls.txt');
  const python = join(base, 'python');
  await writeFile(python, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nexec "${findPython()}" "$@"\n`);
  chmodSync(python, 0o755);
  const s = await session({ capabilities: { elicitation: {} }, engine, python });
  try {
    const saved = await s.mcp.save('demo', 'Keys up a tone');
    assert.match(saved.commit, /^[0-9a-f]{7,40}$/);
    assert.equal(saved.checkpoint_question, undefined);
    assert.equal(elicitations(s.mcp).length, 0);
    assert.doesNotMatch(readFileSync(calls, 'utf8'), /snapshot_lessons/, 'no command for a script the engine lacks');
  } finally {
    await s.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('Skip in the form passes on this question only', { timeout: 240000 }, async () => {
  const s = await session({ capabilities: { elicitation: {} } });
  try {
    s.mcp.answer((m) => (m.method === 'elicitation/create' ? { result: { action: 'accept', content: { purpose: 'Skip' } } } : undefined));
    const saved = await s.mcp.save('demo', 'Keys up a tone');
    assert.equal(saved.checkpoint_question.outcome, 'skipped');
    assert.deepEqual(saved.checkpoint_question.answer, {});
  } finally {
    await s.close();
  }
});

test('negative control: keeping the whole chosen version asks nothing', { timeout: 240000 }, async () => {
  const s = await session({ kind: 'kept', capabilities: { elicitation: {} } });
  try {
    const saved = await s.mcp.save('demo', 'Keys only');
    assert.equal(saved.checkpoint_question, undefined);
    assert.equal(elicitations(s.mcp).length, 0);
  } finally {
    await s.close();
  }
});

test('the person can switch questions off', { timeout: 240000 }, async () => {
  const s = await session({ capabilities: { elicitation: {} }, env: { PAWMUSIC_SNAPSHOT_QUESTIONS: 'off' } });
  try {
    const saved = await s.mcp.save('demo', 'Keys up a tone');
    assert.equal(saved.checkpoint_question, undefined);
    assert.equal(elicitations(s.mcp).length, 0);
  } finally {
    await s.close();
  }
});

const FOUND = { ask: true, key: 'k1', question: 'Q?', header: 'H', options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }],
  free_text: 'Something else', skip: 'Skip', why: 'w', evidence: {}, use: 'u' };
const later = (ms, value = FOUND) => () => new Promise((resolve) => setTimeout(() => resolve(value), ms));

// The connector's own path, without the engine: a save call arrives, the kit passes its arguments to the hook.
function unit({ timeoutMs = 1500, run = async () => FOUND } = {}) {
  const out = [];
  const q = createQuestions({ send: (m) => out.push(m), timeoutMs, run });
  q.negotiate({ capabilities: { elicitation: {} }, clientInfo: { name: 'unit-host', version: '1' } });
  return {
    out,
    q,
    forms: () => out.filter((m) => m.method === 'elicitation/create'),
    withdrawn: () => out.filter((m) => m.method === 'notifications/cancelled').map((m) => m.params.requestId),
    arrive(id, songId = 'demo') {
      const message = { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'studio_snapshot', arguments: { songId, message: 'm' } } };
      q.receive(message);
      return message.params.arguments;
    },
    after: (args, commit) => q.afterSave({ config: {}, song: { id: args.songId.trim(), dir: 'unused' }, commit, args }),
    replied: (id) => q.withhold({ jsonrpc: '2.0', id, result: {} }),
  };
}

test('the form wait counts from the start of the save call, not from the end of the check', { timeout: 20000 }, async () => {
  for (const songId of ['demo', ' demo ']) {
    const u = unit({ timeoutMs: 3500, run: later(1200) });
    const started = Date.now();
    const args = u.arrive(7, songId);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const result = await u.after(args, 'abc1234');
    const took = Date.now() - started;
    assert.equal(result.outcome, 'no answer', songId);
    assert.ok(took < 4100, JSON.stringify(songId) + ': the whole call stays inside the question budget, took ' + took + ' ms');
  }
});

test('when the check used up the budget, no form opens and the question travels in the result', { timeout: 20000 }, async () => {
  const u = unit({ timeoutMs: 1500, run: later(1200) });
  const result = await u.after(u.arrive(8), 'abc1234');
  assert.equal(u.forms().length, 0, 'no form that would close at once');
  assert.equal(result.ask_the_person.question, 'Q?');
});

test('the check stops at the same deadline, and a call already past it runs no check', { timeout: 20000 }, async () => {
  const limits = [];
  const u = unit({ timeoutMs: 1500, run: async (config, dir, commit, limitMs) => { limits.push(limitMs); return undefined; } });
  await u.after(u.arrive(9), 'abc1234');
  assert.equal(limits.length, 1);
  assert.ok(limits[0] > 0 && limits[0] <= 1500, 'check limited to the remaining budget, got ' + limits[0]);
  const args = u.arrive(10);
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.equal(await u.after(args, 'def5678'), undefined);
  assert.equal(limits.length, 1, 'no check once the deadline has passed');
});

test('a cancel reaches the open form even when the song id came padded', { timeout: 20000 }, async () => {
  const u = unit({ timeoutMs: 5000 });
  const pending = u.after(u.arrive('save-1', ' demo '), 'abc1234');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(u.forms().length, 1);
  u.q.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'save-1' } });
  const result = await pending;
  assert.deepEqual(u.withdrawn(), [u.forms()[0].id], 'the form is withdrawn');
  assert.equal(result.outcome, 'interrupted');
  assert.equal(u.replied('save-1'), true, 'the cancelled call gets no reply');
});

test('a save superseded while its check runs never opens a stale question', { timeout: 20000 }, async () => {
  // The newer save has already returned when the older check ends.
  const first = unit({ run: later(300) });
  const a = first.after(first.arrive('a'), 'aaa1111');
  first.arrive('b');
  first.replied('b');
  assert.equal(await a, undefined);
  assert.equal(first.forms().length, 0);
  // The newer save is still checking when the older check ends: only the newer one may ask.
  let calls = 0;
  const second = unit({ timeoutMs: 3000, run: () => later(++calls === 1 ? 300 : 600)() });
  const older = second.after(second.arrive('a'), 'aaa1111');
  const newer = second.after(second.arrive('b'), 'bbb2222');
  assert.equal(await older, undefined);
  assert.equal(second.forms().length, 0, 'nothing asked for the superseded save');
  assert.equal((await newer).outcome, 'no answer');
  assert.equal(second.forms().length, 1);
});

test('a question already on screen stays, and a newer save of that song does not open a second one', { timeout: 20000 }, async () => {
  const u = unit({ timeoutMs: 1500, run: async (config, dir, commit) => ({ ...FOUND, key: commit }) });
  const shown = u.after(u.arrive('a'), 'aaa1111');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(u.forms().length, 1);
  assert.equal(await u.after(u.arrive('b'), 'bbb2222'), undefined);
  assert.equal(u.forms().length, 1, 'one form per song at a time');
  assert.deepEqual(u.withdrawn(), [], 'the form on screen is not taken back by the newer save');
  assert.equal((await shown).outcome, 'no answer');
});

test('independent songs keep their own questions', { timeout: 20000 }, async () => {
  const u = unit({ timeoutMs: 1500, run: async (config, dir) => ({ ...FOUND, key: dir }) });
  const one = u.after(u.arrive('a', 'demo'), 'aaa1111');
  const other = u.q.afterSave({ config: {}, song: { id: 'other', dir: 'other' }, commit: 'ccc3333', args: u.arrive('c', 'other') });
  assert.equal((await one).outcome, 'no answer');
  assert.equal((await other).outcome, 'no answer');
  assert.equal(u.forms().length, 2);
});

test('a host cancel still withdraws the form when the agent also says why', { timeout: 240000 }, async () => {
  const s = await session({ capabilities: { elicitation: {} } });
  try {
    let form;
    const opened = new Promise((resolve) => s.mcp.answer((m) => { if (m.method === 'elicitation/create') { form = m; resolve(); } }));
    s.mcp.write({ jsonrpc: '2.0', id: 'save-1', method: 'tools/call', params: { name: 'studio_snapshot', arguments: { songId: 'demo', message: 'Keys up a tone', why: 'Keep the brighter keys take.' } } });
    await opened;
    s.mcp.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'save-1', reason: 'Request timed out' } });
    await s.mcp.request('ping', {});
    await s.mcp.request('ping', {});
    const cancelled = s.mcp.seen.filter((m) => m.method === 'notifications/cancelled');
    assert.deepEqual(cancelled.map((m) => m.params.requestId), [form.id], 'the open form is withdrawn');
    assert.deepEqual(s.mcp.all.filter((m) => m.id === 'save-1'), [], 'no reply to a cancelled call');
  } finally {
    await s.close();
  }
});
