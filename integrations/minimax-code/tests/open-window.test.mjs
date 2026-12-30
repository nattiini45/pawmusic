import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { cleanup, findPython, makeStubEngine, makeStubSong, pluginRoot, repoRoot, startMcp, startStudio, tempDir, browserPost, get } from './_harness.mjs';
import {
  CHECK_TIMEOUT_MS, EXIT_READ_MS, MAX_WINDOW_OUTPUT_BYTES, OPEN_TIMEOUT_MS, OPEN_VIEWS, WINDOW_FAILURE_CODES,
  chooseOpenView, findWindow, openWindowProgram,
} from '../miniapp/node/open-window.mjs';
import { openStudioView } from '../miniapp/node/session.mjs';
import { normalizeConfig } from '../miniapp/node/lib.mjs';

const run = promisify(execFile);
const windowsSkip = process.platform === 'win32' ? 'the fake window is a POSIX shebang program' : false;
const quiet = { info() {}, warn() {}, error() {} };

function context(dataDir) {
  return { dataDir, pluginRoot, logger: quiet };
}

async function withTemp(prefix, fn) {
  const dir = await tempDir(prefix);
  try {
    return await fn(dir);
  } finally {
    await cleanup(dir);
  }
}

async function makeFakeExe(dir) {
  const program = join(dir, 'fake-window-program.mjs');
  await writeFile(program, await readFile(join(pluginRoot, 'tests', 'fake-window.mjs')));
  const exe = join(dir, 'fake-window.exe');
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(exe, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(program) + ' "$@"\n');
  await chmod(exe, 0o755);
  return exe;
}

function fakeChildProgram(responses = {}) {
  const defaults = {
    check: { stdout: JSON.stringify({ ok: true, protocol: 1, version: '0.1.0' }) + '\n' },
    open: { stdout: JSON.stringify({ ok: true, window: 'opened', port: 12345 }) + '\n' },
  };
  const calls = [];
  const spawnProcess = (exe, args, options) => {
    calls.push({ exe, args, options });
    const command = args[0];
    const spec = typeof responses === 'function' ? responses(command, exe, args, options) : (responses[command] ?? defaults[command]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.destroy = () => {};
    child.stderr = new EventEmitter();
    child.stderr.destroy = () => {};
    child.kill = () => { child.killed = true; };
    const answer = () => {
      if (spec.stdout !== undefined) child.stdout.emit('data', Buffer.from(spec.stdout));
      if (spec.stderr !== undefined) child.stderr.emit('data', Buffer.from(spec.stderr));
    };
    const exit = () => child.emit('exit', spec.code ?? 0, spec.signal ?? null);
    process.nextTick(() => {
      if (spec.exitFirst) {
        exit();
        setTimeout(() => {
          answer();
          if (!spec.keepOpen) child.stdout.emit('end');
        }, spec.delay ?? 10);
      } else if (spec.keepOpen) {
        answer();
      } else {
        answer();
        child.stdout.emit('end');
        process.nextTick(exit);
      }
    });
    return child;
  };
  return { spawnProcess, calls };
}

async function fakeEnv(extra = {}) {
  const dir = await tempDir('paw-window-');
  const exe = await makeFakeExe(dir);
  const dataDir = join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
  return {
    dir, exe, dataDir,
    async configure(config) {
      await writeFile(join(dataDir, 'fake-window.json'), JSON.stringify(config));
    },
    env(extraEnv = {}) {
      const env = { ...process.env, ...extraEnv };
      delete env.PAWMUSIC_OPEN;
      return { ...env, PAWMUSIC_WINDOW: exe };
    },
    async calls() {
      try {
        return (await readFile(join(dataDir, 'fake-window-calls.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    async cleanup() {
      await cleanup(dir);
    },
  };
}

test('the view order is call, PAWMUSIC_OPEN, config open, then the browser default', () => {
  assert.deepEqual(OPEN_VIEWS, ['browser', 'auto', 'window']);
  assert.equal(chooseOpenView({ view: undefined, env: {}, config: {} }), 'browser');
  assert.equal(chooseOpenView({ env: {}, config: { open: 'auto' } }), 'auto');
  assert.equal(chooseOpenView({ env: { PAWMUSIC_OPEN: 'window' }, config: { open: 'auto' } }), 'window');
  assert.equal(chooseOpenView({ view: 'browser', env: { PAWMUSIC_OPEN: 'window' }, config: { open: 'auto' } }), 'browser');
  assert.equal(chooseOpenView({ view: 'auto', env: { PAWMUSIC_OPEN: 'window' }, config: { open: 'window' } }), 'auto');
  assert.equal(chooseOpenView({ view: 'window', env: { PAWMUSIC_OPEN: 'browser' }, config: { open: 'browser' } }), 'window');
  assert.equal(chooseOpenView({ env: { PAWMUSIC_OPEN: '  ' }, config: { open: 'window' } }), 'window');
  assert.equal(chooseOpenView({ env: {}, config: { open: '' } }), 'browser');
});

test('an unknown view from any of the three sources is a plain error naming all three allowed values', () => {
  const cases = [
    { view: 'sometimes', env: {}, config: {} },
    { env: { PAWMUSIC_OPEN: 'sometimes' }, config: {} },
    { env: {}, config: { open: 'sometimes' } },
  ];
  for (const options of cases) {
    assert.throws(() => chooseOpenView(options), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.status, undefined, 'a plain error, not an HTTP error');
      assert.match(error.message, /sometimes/);
      assert.match(error.message, /browser/);
      assert.match(error.message, /auto/);
      assert.match(error.message, /window/);
      return true;
    });
  }
});

test('the open setting survives normalization and every settings save', async () => {
  const base = { engine: 'E', songs: [] };
  assert.equal(normalizeConfig({ ...base, open: 'window' }).open, 'window');
  assert.equal(normalizeConfig({ ...base, open: 'auto' }).open, 'auto');
  assert.equal(normalizeConfig({ ...base, open: 'browser' }).open, 'browser');
  assert.equal('open' in normalizeConfig(base), false);

  await withTemp('paw-open-config-', async (temp) => {
    const engine = await makeStubEngine(join(temp, 'engine'));
    const song = await makeStubSong(join(temp, 'song'));
    const studio = await startStudio({ dataDir: join(temp, 'data'), engine, songs: [{ id: 'demo', dir: song }], python: process.execPath });
    try {
      const saved = await browserPost(studio.port, '/api/config', { open: 'window' });
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
      assert.equal(saved.data.open, 'window');
      const path = join(studio.dataDir, 'config.json');
      assert.equal(JSON.parse(await readFile(path, 'utf8')).open, 'window');
      await browserPost(studio.port, '/api/config', { accent: 'rose' });
      await browserPost(studio.port, '/api/config', { engine, songs: [song], plugins: [] });
      assert.equal(JSON.parse(await readFile(path, 'utf8')).open, 'window');
      assert.equal((await get(studio.base, '/api/config')).data.open, 'window');

      const before = await readFile(path, 'utf8');
      for (const bad of ['sometimes', 'WINDOW', 'browser auto']) {
        const refused = await browserPost(studio.port, '/api/config', { open: bad });
        assert.equal(refused.status, 400, bad + ' must be refused');
        assert.match(refused.data.error.message, /browser/);
        assert.match(refused.data.error.message, /auto/);
        assert.match(refused.data.error.message, /window/);
        assert.equal(await readFile(path, 'utf8'), before, 'a refused save writes nothing');
      }
      const cleared = await browserPost(studio.port, '/api/config', { open: '' });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
      assert.equal('open' in JSON.parse(await readFile(path, 'utf8')), false);
      assert.equal('open' in (await get(studio.base, '/api/config')).data, false);
    } finally {
      await studio.close();
    }
  });
});

test('Windows paths are accepted and checked with an injectable platform and file check', async () => {
  const exists = async (path) => path === 'C:\\Program Files\\pawmusic\\pawmusic.exe' || path === 'C:/Tools/window.exe';
  const drive = 'C:\\Program Files\\pawmusic\\pawmusic.exe';
  assert.deepEqual(await findWindow({ platform: 'win32', env: { PAWMUSIC_WINDOW: drive }, pathExists: exists }), { exe: drive });
  assert.deepEqual(await findWindow({ platform: 'win32', env: { PAWMUSIC_WINDOW: 'C:/Tools/window.exe' }, pathExists: exists }), { exe: 'C:/Tools/window.exe' });

  const refused = [
    'relative\\window.exe',
    '.\\window.exe',
    'C:window.exe',
    '\\\\server\\share\\window.exe',
    '//server/share/window.exe',
    'C:\\Tools\\window.cmd',
    'C:\\Tools\\window.exe.cmd',
    'C:\\Tools\\window',
    'C:\\Tools\\window.exe\0',
    '/tmp/window.exe',
    '/window.exe',
  ];
  for (const candidate of refused) {
    const found = await findWindow({ platform: 'win32', env: { PAWMUSIC_WINDOW: candidate }, pathExists: async () => true });
    assert.ok(found.failure, candidate + ' must be refused');
    assert.equal(found.failure.code, 'failed');
    assert.match(found.failure.message, /absolute local \.exe/);
  }
  const missing = await findWindow({ platform: 'win32', env: { PAWMUSIC_WINDOW: 'C:\\Tools\\missing.exe' }, pathExists: async () => false });
  assert.equal(missing.failure.code, 'failed');
  assert.match(missing.failure.message, /not found/);
  assert.deepEqual(await findWindow({ platform: 'linux', env: { PAWMUSIC_WINDOW: '/tmp/window.exe' }, pathExists: async () => true }), { exe: '/tmp/window.exe' });
  const posixRefused = await findWindow({ platform: 'linux', env: { PAWMUSIC_WINDOW: 'C:\\Tools\\window.exe' }, pathExists: async () => true });
  assert.ok(posixRefused.failure, 'a Windows drive path is not a local .exe on this platform');
});

test('the install record is read with protocol, version and exe checks, and PAWMUSIC_WINDOW replaces it', async () => {
  const local = 'D:\\pawmusic\\Local';
  const recordPath = local + '\\PawMusic\\desktop-install.json';
  const exe = 'D:\\pawmusic\\Local\\pawmusic\\pawmusic.exe';
  const seen = [];
  const readText = async (path) => {
    seen.push(path);
    return JSON.stringify({ protocol: 1, version: '0.1.0', exe });
  };
  const found = await findWindow({ platform: 'win32', env: { LOCALAPPDATA: local }, readText, pathExists: async (p) => p === exe });
  assert.deepEqual(found, { exe });
  assert.deepEqual(seen, [recordPath]);

  const absent = await findWindow({
    platform: 'win32', env: { LOCALAPPDATA: local },
    readText: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
  });
  assert.equal(absent.failure.code, 'not_installed');
  assert.match(absent.failure.message, /not installed/);

  const badRecords = [
    '{not json',
    JSON.stringify({ protocol: 1, version: '0.1.0' }),
    JSON.stringify({ protocol: 1, version: '0.1.0', exe: 'relative.exe' }),
    JSON.stringify({ protocol: 1, version: '0.1.0', exe: '\\\\server\\share\\window.exe' }),
    JSON.stringify({ protocol: 1, version: '0.1.0', exe: 'C:\\Tools\\window.cmd' }),
    JSON.stringify({ protocol: 2, version: '0.1.0', exe }),
    JSON.stringify({ protocol: 1, exe }),
    JSON.stringify({ protocol: 1, version: '0.1.0', exe: 42 }),
  ];
  for (const text of badRecords) {
    const result = await findWindow({ platform: 'win32', env: { LOCALAPPDATA: local }, readText: async () => text, pathExists: async () => true });
    assert.ok(result.failure, text + ' should be refused');
    assert.equal(result.failure.code, 'failed');
  }

  const override = await findWindow({
    platform: 'win32', env: { LOCALAPPDATA: local, PAWMUSIC_WINDOW: 'C:\\Tools\\dev.exe' },
    readText: async () => { throw new Error('should not read the record'); },
    pathExists: async (p) => p === 'C:\\Tools\\dev.exe',
  });
  assert.deepEqual(override, { exe: 'C:\\Tools\\dev.exe' });
});

test('time limits are the agreed three and twenty seconds with a bounded answer size', () => {
  assert.equal(CHECK_TIMEOUT_MS, 3000);
  assert.equal(OPEN_TIMEOUT_MS, 20000);
  assert.equal(EXIT_READ_MS, 500);
  assert.ok(Number.isInteger(MAX_WINDOW_OUTPUT_BYTES) && MAX_WINDOW_OUTPUT_BYTES > 0 && MAX_WINDOW_OUTPUT_BYTES <= 1024 * 1024);
  assert.deepEqual(WINDOW_FAILURE_CODES, ['not_configured', 'studio_too_old', 'studio_unreachable', 'unknown_song', 'no_display', 'failed']);
});

test('a reply that arrives after exit is read, and a pipe held open waits at most 500 ms', async () => {
  const lateEnd = fakeChildProgram({
    open: { exitFirst: true, delay: 20, stdout: JSON.stringify({ ok: true, window: 'opened', port: 12345 }) + '\n' },
  });
  const first = await openWindowProgram({
    dataDir: '/tmp/data', env: { PAWMUSIC_WINDOW: '/tmp/fake.exe' }, platform: 'linux',
    pathExists: async () => true, spawnProcess: lateEnd.spawnProcess,
  });
  assert.deepEqual(first, { ok: true, window: 'opened', port: 12345 });

  const heldOpen = fakeChildProgram({
    open: { exitFirst: true, delay: 20, keepOpen: true, stdout: JSON.stringify({ ok: true, window: 'focused', port: 23456 }) + '\n' },
  });
  const started = Date.now();
  const second = await openWindowProgram({
    dataDir: '/tmp/data', env: { PAWMUSIC_WINDOW: '/tmp/fake.exe' }, platform: 'linux',
    pathExists: async () => true, spawnProcess: heldOpen.spawnProcess,
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(second, { ok: true, window: 'focused', port: 23456 });
  assert.ok(elapsed >= 450 && elapsed < 1500, 'the pipe drain is capped at about 500 ms: ' + elapsed);
});

test('check runs hidden and open is not hidden, with no shell', async () => {
  const fake = fakeChildProgram();
  const result = await openWindowProgram({
    dataDir: '/tmp/data', env: { PAWMUSIC_WINDOW: '/tmp/fake.exe' }, platform: 'linux',
    pathExists: async () => true, spawnProcess: fake.spawnProcess,
  });
  assert.deepEqual(result, { ok: true, window: 'opened', port: 12345 });
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[0].args[0], 'check');
  assert.equal(fake.calls[0].options.windowsHide, true);
  assert.equal(fake.calls[1].args[0], 'open');
  assert.equal(fake.calls[1].options.windowsHide, false);
  assert.equal(fake.calls[0].options.shell, false);
  assert.equal(fake.calls[1].options.shell, false);
});

test('window mode opens, focuses, passes only the data folder and song, and includes no secrets', { skip: windowsSkip }, async () => {
  const fake = await fakeEnv();
  try {
    let result = await openStudioView(context(fake.dataDir), { view: 'window', song: 'demo', env: fake.env() });
    assert.deepEqual(result, { opened: 'window', window: 'opened', port: 12345 });
    let calls = await fake.calls();
    assert.deepEqual(calls[0].args, ['check', '--data-dir', resolve(fake.dataDir)]);
    assert.deepEqual(calls[1].args, ['open', '--data-dir', resolve(fake.dataDir), '--song', 'demo']);
    assert.equal(calls[1].song, 'demo');
    assert.ok(!JSON.stringify(calls).includes('token'), 'no credential reaches the window arguments');

    await fake.configure({ open: { json: { ok: true, window: 'focused', port: 23456 } } });
    result = await openStudioView(context(fake.dataDir), { view: 'window', env: fake.env() });
    assert.deepEqual(result, { opened: 'window', window: 'focused', port: 23456 });
    calls = await fake.calls();
    assert.deepEqual(calls.at(-1).args, ['open', '--data-dir', resolve(fake.dataDir)]);
  } finally {
    await fake.cleanup();
  }
});

test('each window failure code is a plain error with its code and one sentence in window mode', { skip: windowsSkip }, async () => {
  const fake = await fakeEnv();
  try {
    for (const code of WINDOW_FAILURE_CODES) {
      await fake.configure({ open: { json: { ok: false, code, message: 'Plain reason for ' + code + '.' }, exit: 1 } });
      await assert.rejects(openStudioView(context(fake.dataDir), { view: 'window', env: fake.env() }), (error) => {
        assert.equal(error.code, code);
        assert.equal(error.message, 'Plain reason for ' + code + '.');
        return true;
      });
    }
  } finally {
    await fake.cleanup();
  }
});

test('window mode never falls back to the browser and starts no Studio of its own', { skip: windowsSkip }, async () => {
  const fake = await fakeEnv();
  try {
    await fake.configure({ open: { json: { ok: false, code: 'not_configured', message: 'Set the engine and song folders in Settings first.' }, exit: 1 } });
    await assert.rejects(openStudioView(context(fake.dataDir), { view: 'window', env: fake.env() }), (error) => {
      assert.equal(error.code, 'not_configured');
      assert.match(error.message, /Settings first/);
      return true;
    });
    await assert.rejects(readFile(join(fake.dataDir, 'session.json'), 'utf8'), { code: 'ENOENT' });
  } finally {
    await fake.cleanup();
  }
});

test('auto on Windows uses the window when check passes, and falls back to the link with code and reason', async () => {
  await withTemp('paw-open-auto-win-', async (temp) => {
    const exe = 'C:\\Tools\\pawmusic\\window.exe';
    const base = { view: 'auto', env: { PAWMUSIC_WINDOW: exe }, platform: 'win32', pathExists: async (p) => p === exe };
    let fake = fakeChildProgram();
    let result = await openStudioView(context(temp), { ...base, spawnProcess: fake.spawnProcess });
    try {
      assert.deepEqual(result, { opened: 'window', window: 'opened', port: 12345 });
      assert.equal(fake.calls[0].exe, exe);
      assert.deepEqual(fake.calls[0].args, ['check', '--data-dir', resolve(temp)]);
      assert.deepEqual(fake.calls[1].args, ['open', '--data-dir', resolve(temp)]);
    } finally {
      await result.dispose?.();
    }

    fake = fakeChildProgram({ open: { stdout: JSON.stringify({ ok: false, code: 'unknown_song', message: 'That song is not in this data folder.' }) + '\n', code: 1 } });
    result = await openStudioView(context(temp), { ...base, spawnProcess: fake.spawnProcess });
    try {
      assert.equal(result.opened, 'browser');
      assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/dashboard$/);
      assert.equal(result.code, 'unknown_song');
      assert.equal(result.message, 'That song is not in this data folder.');
      assert.equal(typeof result.dispose, 'function');
    } finally {
      await result.dispose?.();
    }

    fake = fakeChildProgram({ check: { stdout: JSON.stringify({ ok: false, code: 'studio_too_old', message: 'The installed Studio is too old.' }) + '\n', code: 1 } });
    result = await openStudioView(context(temp), { ...base, spawnProcess: fake.spawnProcess });
    try {
      assert.equal(result.opened, 'browser');
      assert.equal(result.code, 'studio_too_old');
      assert.equal(result.message, 'The installed Studio is too old.');
      assert.equal(fake.calls.length, 1, 'open is not run when check fails');
    } finally {
      await result.dispose?.();
    }
  });
});

test('auto on anything but Windows returns the link and runs no window', async () => {
  await withTemp('paw-open-auto-linux-', async (temp) => {
    const fake = fakeChildProgram();
    const result = await openStudioView(context(temp), {
      view: 'auto', env: { PAWMUSIC_WINDOW: '/tmp/fake.exe' }, platform: 'linux', song: 'demo', spawnProcess: fake.spawnProcess,
    });
    try {
      assert.equal(result.opened, 'browser');
      assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/dashboard\?song=demo$/);
      assert.equal(result.code, 'not_windows');
      assert.match(result.message, /Windows/);
      assert.equal('note' in result, false);
      assert.deepEqual(fake.calls, [], 'the window is never run');
    } finally {
      await result.dispose?.();
    }
  });
});

test('a missing installation is not_installed, not_windows on other systems, and a bad record is failed', async () => {
  await withTemp('paw-window-record-', async (temp) => {
    const env = { ...process.env };
    delete env.PAWMUSIC_WINDOW;
    delete env.PAWMUSIC_OPEN;
    const stubBrowser = async () => ({ url: 'http://127.0.0.1:9/dashboard' });
    let result = await openStudioView(context(temp), { view: 'auto', env, platform: 'win32', openBrowser: stubBrowser });
    assert.equal(result.opened, 'browser');
    assert.equal(result.url, 'http://127.0.0.1:9/dashboard');
    assert.equal(result.code, 'not_installed');
    assert.match(result.message, /not installed/);
    await assert.rejects(openStudioView(context(temp), { view: 'window', env, platform: 'win32' }), (error) => {
      assert.equal(error.code, 'not_installed');
      assert.match(error.message, /not installed/);
      return true;
    });
    await assert.rejects(openStudioView(context(temp), { view: 'window', env, platform: 'linux' }), (error) => {
      assert.equal(error.code, 'not_windows');
      assert.match(error.message, /Windows/);
      return true;
    });

    const record = join(temp, 'PawMusic', 'desktop-install.json');
    await mkdir(dirname(record), { recursive: true });
    await writeFile(record, '{broken');
    const recordEnv = { ...env, LOCALAPPDATA: temp };
    await assert.rejects(openStudioView(context(temp), { view: 'window', env: recordEnv, platform: 'win32' }), (error) => {
      assert.equal(error.code, 'failed');
      assert.match(error.message, /install record/);
      return true;
    });
    result = await openStudioView(context(temp), { view: 'auto', env: recordEnv, platform: 'win32', openBrowser: stubBrowser });
    assert.equal(result.opened, 'browser');
    assert.equal(result.code, 'failed');
  });
});

test('wrong protocol, garbage, extra lines, oversized output and crashes are failures', { skip: windowsSkip }, async () => {
  const fake = await fakeEnv();
  try {
    const cases = [
      [{ check: { json: { ok: true, protocol: 2, version: '0.1.0' } } }, /protocol/i],
      [{ check: { garbage: 'not json\n' } }, /output/i],
      [{ check: { garbage: '{"ok":true,"protocol":1,"version":"0.1.0"}\nextra\n' } }, /one line|output/i],
      [{ check: { garbage: '' } }, /no answer|output/i],
      [{ check: { oversized: MAX_WINDOW_OUTPUT_BYTES + 1024 } }, /oversized/i],
      [{ check: { exit: 3 } }, /exited with code 3/i],
      [{ open: { exit: 7 } }, /exited with code 7/i],
      [{ open: { json: { ok: true, window: 'elsewhere', port: 12345 } } }, /answer/i],
      [{ open: { json: { ok: false, code: 'invented', message: 'Nope.' }, exit: 1 } }, /answer|fail/i],
    ];
    for (const [config, pattern] of cases) {
      await fake.configure(config);
      await assert.rejects(openStudioView(context(fake.dataDir), { view: 'window', env: fake.env() }), (error) => {
        assert.equal(error.code, 'failed', JSON.stringify(config));
        assert.match(error.message, pattern, JSON.stringify(config));
        return true;
      });
    }
  } finally {
    await fake.cleanup();
  }
});

test('a window that hangs past the limit is killed, and only the command we started', { skip: windowsSkip }, async () => {
  const fake = await fakeEnv();
  let grandchild;
  try {
    await fake.configure({ open: { hangMs: 10000, pidFile: 'open.pid', grandchildPidFile: 'grandchild.pid', grandchildMs: 6000 } });
    const started = Date.now();
    await assert.rejects(openStudioView(context(fake.dataDir), {
      view: 'window', env: fake.env(), checkTimeoutMs: 150, openTimeoutMs: 150,
    }), (error) => {
      assert.equal(error.code, 'failed');
      assert.match(error.message, /in time/i);
      return true;
    });
    assert.ok(Date.now() - started < 3000, 'the timeout returns promptly');
    const pid = Number(await readFile(join(fake.dataDir, 'open.pid'), 'utf8'));
    grandchild = Number(await readFile(join(fake.dataDir, 'grandchild.pid'), 'utf8'));
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the command we started is gone');
    process.kill(grandchild, 0);
  } finally {
    if (grandchild) {
      try { process.kill(grandchild, 'SIGKILL'); } catch { /* already gone */ }
    }
    await fake.cleanup();
  }
});

test('a window whose child keeps stdout open still succeeds on the window process exiting', { skip: windowsSkip }, async () => {
  const fake = await fakeEnv();
  try {
    await fake.configure({ open: { json: { ok: true, window: 'opened', port: 12345 }, keepStdoutOpenMs: 3000 } });
    const started = Date.now();
    const result = await openStudioView(context(fake.dataDir), {
      view: 'window', env: fake.env(), openTimeoutMs: 500,
    });
    assert.deepEqual(result, { opened: 'window', window: 'opened', port: 12345 });
    assert.ok(Date.now() - started < 1500, 'it does not wait for the inherited pipe to close');
  } finally {
    await fake.cleanup();
  }
});

test('browser studios get a link that opens the song', async () => {
  await withTemp('paw-open-browser-', async (temp) => {
    const result = await openStudioView(context(temp), { view: 'browser', song: 'demo', env: {}, platform: 'linux' });
    try {
      assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/dashboard\?song=demo$/);
      assert.equal('note' in result, false);
      assert.equal(typeof result.dispose, 'function');
    } finally {
      await result.dispose?.();
    }
  });
});

test('paw.py session open takes --view and --song and uses the same opener', { skip: windowsSkip }, async () => {
  const fake = await fakeEnv();
  try {
    const python = findPython();
    const env = { ...process.env, PAWMUSIC_STUDIO_DATA: fake.dataDir, PAWMUSIC_WINDOW: fake.exe };
    delete env.PAWMUSIC_OPEN;
    const { stdout } = await run(python, [join(repoRoot, 'Tools', 'paw.py'), 'session', 'open', '--view', 'window', '--song', 'demo'], { env, timeout: 15000, windowsHide: true });
    const result = JSON.parse(stdout);
    assert.deepEqual(result, { opened: 'window', window: 'opened', port: 12345 });
    const calls = await fake.calls();
    assert.deepEqual(calls.at(-1).args, ['open', '--data-dir', resolve(fake.dataDir), '--song', 'demo']);

    await assert.rejects(run(python, [join(repoRoot, 'Tools', 'paw.py'), 'session', 'open', '--view', 'sometimes'], { env, timeout: 15000, windowsHide: true }), (error) => {
      assert.notEqual(error.code, 0);
      assert.match(error.stderr, /browser/);
      assert.match(error.stderr, /auto/);
      assert.match(error.stderr, /window/);
      return true;
    });
  } finally {
    await fake.cleanup();
  }
});

test('studio_open uses the saved open setting, overrides it, reports window mode and returns error without a link', { skip: windowsSkip }, async () => {
  const fake = await fakeEnv();
  const mcpData = join(fake.dir, 'mcp-data');
  await mkdir(mcpData, { recursive: true });
  await writeFile(join(mcpData, 'config.json'), JSON.stringify({ engine: join(mcpData, 'engine'), python: '', songs: [], plugins: [], open: 'window' }, null, 2) + '\n');
  await writeFile(join(mcpData, 'fake-window.json'), JSON.stringify({}));
  const client = startMcp({ mcpData, env: { PAWMUSIC_WINDOW: fake.exe, PAWMUSIC_OPEN: '' } });
  async function call(name, args = {}) {
    const { result } = await client.request('tools/call', { name, arguments: args });
    return result;
  }
  try {
    await client.request('initialize', { protocolVersion: '2025-11-25' });
    let result = await call('studio_open');
    assert.equal(result.isError, false, result.content?.[0]?.text);
    assert.deepEqual(JSON.parse(result.content[0].text), { opened: 'window', window: 'opened', port: 12345 });

    result = await call('studio_open', { view: 'window', song: 'demo' });
    assert.equal(result.isError, false, result.content?.[0]?.text);
    assert.deepEqual(JSON.parse(result.content[0].text), { opened: 'window', window: 'opened', port: 12345 });

    result = await call('studio_open', { view: 'browser', song: 'demo' });
    assert.equal(result.isError, false, result.content?.[0]?.text);
    const browser = JSON.parse(result.content[0].text);
    assert.match(browser.url, /^http:\/\/127\.0\.0\.1:\d+\/dashboard\?song=demo$/);
    assert.equal('note' in browser, false);
    assert.equal(browser.owned, true);
    assert.deepEqual(JSON.parse((await call('studio_close')).content[0].text), { closed: true });

    result = await call('studio_open', { view: 'auto' });
    assert.equal(result.isError, false, result.content?.[0]?.text);
    const auto = JSON.parse(result.content[0].text);
    assert.equal(auto.opened, 'browser');
    assert.match(auto.message, /Windows/);
    assert.equal(auto.code, 'not_windows');
    assert.equal(auto.owned, true);
    assert.deepEqual(JSON.parse((await call('studio_close')).content[0].text), { closed: true });

    await writeFile(join(mcpData, 'fake-window.json'), JSON.stringify({ open: { json: { ok: false, code: 'not_configured', message: 'Configure the engine first.' }, exit: 1 } }));
    result = await call('studio_open', { view: 'window' });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'not_configured');
    assert.match(result.content[0].text, /Configure the engine first/);
    assert.ok(!result.content[0].text.includes('/dashboard'));

    result = await call('studio_open', { view: 'sometimes' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /browser/);
    assert.match(result.content[0].text, /auto/);
    assert.match(result.content[0].text, /window/);
  } finally {
    await client.close();
    await fake.cleanup();
  }
});
