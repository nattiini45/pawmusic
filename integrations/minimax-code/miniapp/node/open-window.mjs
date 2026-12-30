// Decide between the desktop window and Studio's browser dashboard, find the
// installed window, and run its check and open commands.
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join, win32 } from 'node:path';

export const OPEN_VIEWS = ['browser', 'auto', 'window'];
export const WINDOW_FAILURE_CODES = ['not_configured', 'studio_too_old', 'studio_unreachable', 'unknown_song', 'no_display', 'failed'];
export const CHECK_TIMEOUT_MS = 3000;
export const OPEN_TIMEOUT_MS = 20000;
export const EXIT_READ_MS = 500;
export const MAX_WINDOW_OUTPUT_BYTES = 64 * 1024;
const WINDOW_PROTOCOL = 1;
const FAILURE_MESSAGES = {
  not_configured: 'The data folder has no engine or songs yet.',
  studio_too_old: 'The installed Studio is too old for the desktop window.',
  studio_unreachable: 'Studio could not be started or reached.',
  unknown_song: 'That song is not in this data folder.',
  no_display: 'No desktop session or usable graphics are available.',
  failed: 'The desktop window could not open.',
};

export function chooseOpenView({ view, env = process.env, config } = {}) {
  const sources = [
    ['view', view],
    ['PAWMUSIC_OPEN', env?.PAWMUSIC_OPEN],
    ['config open', config?.open],
  ];
  for (const [source, raw] of sources) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') {
      throw new Error('Unknown open view "' + String(raw) + '" from ' + source + '. Use browser, auto or window.');
    }
    const value = raw.trim();
    if (!value) continue;
    if (!OPEN_VIEWS.includes(value)) {
      throw new Error('Unknown open view "' + value + '" from ' + source + '. Use browser, auto or window.');
    }
    return value;
  }
  return 'browser';
}

async function defaultPathExists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function defaultReadText(path) {
  return readFile(path, 'utf8');
}

function localExe(path, platform) {
  if (typeof path !== 'string' || !path) return false;
  if (/[\u0000-\u001f"]/.test(path)) return false;
  if (/^[\\/]{2}/.test(path)) return false;
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(path)) return false;
  } else if (!path.startsWith('/')) {
    return false;
  }
  return /\.exe$/i.test(path);
}

async function validateExe(candidate, { pathExists, label, platform }) {
  if (!localExe(candidate, platform)) return { failure: { code: 'failed', message: label + ' must name an absolute local .exe.' } };
  let exists = false;
  try {
    exists = await pathExists(candidate);
  } catch {
    exists = false;
  }
  if (!exists) return { failure: { code: 'failed', message: label + ' points to a .exe that was not found.' } };
  return { exe: candidate };
}

export async function findWindow({ env = process.env, platform = process.platform, pathExists = defaultPathExists, readText = defaultReadText } = {}) {
  const development = env?.PAWMUSIC_WINDOW;
  if (typeof development === 'string' && development.trim()) {
    return validateExe(development.trim(), { pathExists, label: 'PAWMUSIC_WINDOW', platform });
  }
  const local = env?.LOCALAPPDATA;
  if (typeof local !== 'string' || !local.trim()) return { failure: { code: 'not_installed', message: 'The desktop window is not installed.' } };
  const recordPath = platform === 'win32' && /^[A-Za-z]:/.test(local)
    ? win32.join(local, 'PawMusic', 'desktop-install.json')
    : join(local, 'PawMusic', 'desktop-install.json');
  let text;
  try {
    text = await readText(recordPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { failure: { code: 'not_installed', message: 'The desktop window is not installed.' } };
    return { failure: { code: 'failed', message: 'The desktop window install record could not be read.' } };
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return { failure: { code: 'failed', message: 'The desktop window install record is not valid JSON.' } };
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { failure: { code: 'failed', message: 'The desktop window install record is not an object.' } };
  }
  if (record.protocol !== WINDOW_PROTOCOL) {
    return { failure: { code: 'failed', message: 'The desktop window install record uses an unsupported protocol.' } };
  }
  if (typeof record.version !== 'string' || !record.version.trim() || typeof record.exe !== 'string' || !record.exe.trim()) {
    return { failure: { code: 'failed', message: 'The desktop window install record is incomplete.' } };
  }
  return validateExe(record.exe.trim(), { pathExists, label: 'The desktop window install record', platform });
}

function failed(message, code = 'failed') {
  return { ok: false, code, message };
}

function oneLine(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

function parseWindowAnswer(stdout, command) {
  const text = stdout.trim();
  if (!text) return { ok: false, code: 'failed', message: 'The desktop window returned no answer.' };
  if (/[\r\n]/.test(text)) return { ok: false, code: 'failed', message: 'The desktop window returned more than one line of output.' };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, code: 'failed', message: 'The desktop window returned unreadable output.' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, code: 'failed', message: 'The desktop window returned an unexpected answer.' };
  }
  if (data.ok === false) {
    if (!WINDOW_FAILURE_CODES.includes(data.code)) {
      return { ok: false, code: 'failed', message: 'The desktop window returned an unexpected answer.', answered: true };
    }
    const message = typeof data.message === 'string' && oneLine(data.message) ? oneLine(data.message) : FAILURE_MESSAGES[data.code];
    return { ok: false, code: data.code, message, answered: true };
  }
  if (command === 'check') {
    if (data.ok === true && data.protocol === WINDOW_PROTOCOL && typeof data.version === 'string') {
      return { ok: true, protocol: WINDOW_PROTOCOL, version: data.version };
    }
    if (data.ok === true && data.protocol !== WINDOW_PROTOCOL) {
      return { ok: false, code: 'failed', message: 'The desktop window uses an unsupported protocol.' };
    }
    return { ok: false, code: 'failed', message: 'The desktop window returned an unexpected answer.' };
  }
  if (data.ok === true && (data.window === 'opened' || data.window === 'focused') && Number.isInteger(data.port) && data.port >= 1 && data.port <= 65535) {
    return { ok: true, window: data.window, port: data.port };
  }
  return { ok: false, code: 'failed', message: 'The desktop window returned an unexpected answer.' };
}

async function runWindowCommand({ exe, command, dataDir, song, timeoutMs, spawnProcess = spawn }) {
  const args = [command, '--data-dir', dataDir];
  if (command === 'open' && song !== undefined) args.push('--song', song);
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawnProcess(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: command === 'check' });
    } catch {
      resolvePromise(failed('The desktop window could not be started.'));
      return;
    }
    let settled = false;
    let buffer = '';
    let bytes = 0;
    let exited = false;
    let exitCode = null;
    let stdoutEnded = false;
    let timer = null;
    let answerTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(answerTimer);
      try { child.stdout?.removeListener('data', onData); } catch { /* stream already gone */ }
      try { child.stdout?.removeListener('end', onEnd); } catch { /* stream already gone */ }
      try { child.stderr?.removeListener('data', onStderr); } catch { /* stream already gone */ }
      try { child.stdout?.destroy(); } catch { /* stream already gone */ }
      try { child.stderr?.destroy(); } catch { /* stream already gone */ }
      resolvePromise(result);
    };
    const killChild = () => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    };
    const decide = () => {
      if (settled) return;
      const answer = parseWindowAnswer(buffer, command);
      const clean = answer.ok ? answer : { ok: false, code: answer.code, message: answer.message };
      if (exitCode !== 0) {
        if (answer.answered === true) {
          finish(clean);
          return;
        }
        finish(failed(exitCode === null ? 'The desktop window stopped unexpectedly.' : 'The desktop window exited with code ' + exitCode + '.'));
        return;
      }
      finish(clean);
    };
    function onData(chunk) {
      if (settled) return;
      bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (bytes > MAX_WINDOW_OUTPUT_BYTES) {
        killChild();
        finish(failed('The desktop window sent an oversized answer.'));
        return;
      }
      buffer += chunk.toString('utf8');
    }
    function onEnd() {
      stdoutEnded = true;
      if (exited) decide();
    }
    function onStderr() {}
    timer = setTimeout(() => {
      killChild();
      finish(failed(command === 'check' ? 'The desktop window did not answer its check in time.' : 'The desktop window did not answer in time.'));
    }, timeoutMs);
    child.on('error', () => finish(failed('The desktop window could not be started.')));
    child.stdout?.on('data', onData);
    child.stdout?.on('end', onEnd);
    child.stderr?.on('data', onStderr);
    child.on('exit', (code) => {
      if (settled) return;
      exited = true;
      exitCode = code;
      clearTimeout(timer);
      if (stdoutEnded || !child.stdout) {
        decide();
        return;
      }
      answerTimer = setTimeout(decide, EXIT_READ_MS);
    });
  });
}

export async function openWindowProgram({
  dataDir, song, env = process.env, platform = process.platform,
  pathExists, readText, checkTimeoutMs = CHECK_TIMEOUT_MS, openTimeoutMs = OPEN_TIMEOUT_MS, spawnProcess = spawn,
} = {}) {
  const found = await findWindow({ env, platform, pathExists, readText });
  if (found.failure) return { ok: false, ...found.failure };
  const checked = await runWindowCommand({ exe: found.exe, command: 'check', dataDir, timeoutMs: checkTimeoutMs, spawnProcess });
  if (!checked.ok) return checked;
  return runWindowCommand({ exe: found.exe, command: 'open', dataDir, song, timeoutMs: openTimeoutMs, spawnProcess });
}
