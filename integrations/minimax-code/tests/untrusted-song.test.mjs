// A song folder or a worker state file from someone else must not start a program. Every "program" here
// only writes a marker file.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, chmod, cp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
const posix = process.platform !== 'win32';
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

async function withSong(prepare, run) {
  const temp = await tempDir('untrusted-');
  let studio;
  try {
    const root = await makeSong({ python, root: join(temp, 'song'), tracks: [{ id: 'keys', notes: [{ start_beat: 0, dur_beat: 1, pitch: 60, velocity: 90 }] }] });
    const marker = join(temp, 'RAN');
    const program = join(temp, 'program.sh');
    await writeFile(program, '#!/bin/sh\necho "$0 $*" >> "' + marker + '"\ncat\n', 'utf8');
    await chmod(program, 0o755);
    const song = await prepare({ temp, root, program }) || root;
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: song }] });
    const ran = async () => (existsSync(marker) ? readFile(marker, 'utf8') : '');
    await run({ temp, root: song, program, ran, studio });
  } finally {
    await studio?.close();
    await cleanup(temp);
  }
}

const history = (base) => [
  ['history', () => get(base, '/api/snapshots?id=demo')],
  ['versions', () => get(base, '/api/versions/list?id=demo')],
  ['save', () => post(base, '/api/snapshot', { id: 'demo', message: 'mine' })],
];

async function refusedWithoutRunning({ studio, ran }, name) {
  for (const [what, call] of history(studio.base)) {
    const reply = await call();
    assert.equal(await ran(), '', what + ' started a program');
    assert.equal(reply.data.error?.code, 'unsafe_song', what + ': ' + JSON.stringify(reply.data).slice(0, 300));
    assert.match(reply.data.error.message, name);
  }
  const opened = await get(studio.base, '/api/song?id=demo');
  assert.equal(opened.status, 200, JSON.stringify(opened.data).slice(0, 300));
  assert.equal(await ran(), '', 'opening started a program');
}

for (const [title, settings, named] of [
  ['a filter its attributes name', (program) => '[filter "x"]\n\tclean = ' + program + '\n', /line \d+|filter/],
  ['a command for watching files', (program) => '[core]\n\tfsmonitor = ' + program + '\n', /core\.fsmonitor/],
  ['a signature program for history', (program) => '[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ' + program + '\n', /line \d+|log\./],
  ['another settings file', () => '[include]\n\tpath = ../extra\n', /line \d+|include/],
  ['a setting behind a header', (program) => '[user] name = a\n[core] fsmonitor = ' + program + '\n', /line \d+/],
  ['a setting carried over a line', () => '[user]\n\tname = a\\\n\tb\n', /line \d+|user/],
]) {
  test('Git is not started in a song whose settings hold ' + title, { skip: !posix }, async () => {
    await withSong(async ({ root, program }) => {
      await appendFile(join(root, '.git', 'config'), settings(program));
      await writeFile(join(root, '.gitattributes'), '* filter=x\n');
      await appendFile(join(root, 'memory.md'), 'changed\n');
    }, (it) => refusedWithoutRunning(it, named));
  });
}

test('a song inside someone else\'s repository does not borrow its settings', { skip: !posix }, async () => {
  await withSong(async ({ temp, root, program }) => {
    const outer = join(temp, 'received');
    await cp(root, join(outer, 'song'), { recursive: true });
    await rm(join(outer, 'song', '.git'), { recursive: true });
    git(temp, 'init', '-q', outer);
    git(outer, '-c', 'user.name=a', '-c', 'user.email=a@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'a');
    git(outer, 'config', 'core.fsmonitor', program);
    git(outer, 'config', 'log.showSignature', 'true');
    return join(outer, 'song');
  }, async ({ studio, ran }) => {
    for (const [what, call] of history(studio.base)) {
      const reply = await call();
      assert.ok(reply.data.error, what + ' answered ' + JSON.stringify(reply.data).slice(0, 200));
      assert.equal(await ran(), '', what + ' started a program');
    }
  });
});

test('hook files that came with a song do not run when a version is saved', { skip: !posix }, async () => {
  await withSong(async ({ root, program }) => {
    for (const hook of ['pre-commit', 'post-commit', 'post-index-change', 'commit-msg', 'reference-transaction']) {
      await cp(program, join(root, '.git', 'hooks', hook));
    }
    await appendFile(join(root, 'memory.md'), 'changed\n');
  }, async ({ studio, root, ran }) => {
    for (const [what, call] of history(studio.base)) {
      const reply = await call();
      assert.equal(reply.status, 200, what + ': ' + JSON.stringify(reply.data).slice(0, 300));
      assert.equal(await ran(), '', what + ' ran a hook');
    }
    assert.equal(git(root, 'log', '-1', '--format=%s'), 'mine');
  });
});

test('a remote operation reads only the worker state files Studio writes', { skip: !posix }, async () => {
  await withSong(async () => {}, async ({ temp, program, studio, ran }) => {
    const key = join(temp, 'key');
    await writeFile(key, 'x', { mode: 0o600 });
    const made = join(temp, 'worker_state.json');
    await writeFile(made, JSON.stringify({ status: 'running', url: 'http://127.0.0.1:9', token: 'x', session: 'demo', ssh_key: key, colab_bin: program }));
    for (const operation of ['remote.status', 'remote.models', 'remote.unload', 'remote.stop']) {
      const fields = { 'state-file': made, ...(operation === 'remote.unload' ? { engine: 'basic-pitch' } : {}) };
      const reply = await post(studio.base, '/api/command', { operation, fields });
      assert.equal(await ran(), '', operation + ' started the program the file names');
      assert.match(reply.data.error?.message || '', /state file/, operation + ': ' + JSON.stringify(reply.data).slice(0, 300));
    }
    // Studio's own local worker stays reachable through its state file: not running here, but not refused.
    const own = await post(studio.base, '/api/command', { operation: 'remote.status', fields: { 'state-file': join(studio.dataDir, 'worker', 'local_state.json') } });
    assert.doesNotMatch(own.data.error?.message || '', /reads only its own/);
  });
});
