// Use the running Studio when present. A short-lived loopback runtime provides
// identical validation, jobs and persistence when the dashboard is closed.
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { discoveryProof } from './control.mjs';
import { claimStudio } from './studio-claim.mjs';
import { join, resolve } from 'node:path';
import { start } from './server.mjs';
import { actionFields, bindingStray, describe, endpoint } from '../client/actions.mjs';
import { learnHeaders } from './learn-mcp.mjs';
import { chooseOpenView, openWindowProgram } from './open-window.mjs';

// The only actions whose routes check a live binding; any other action would ignore one.
const BOUND_ACTIONS = ['midi', 'command'];

async function running(dataDir, patienceMs = 1500) {
  try {
    const { port, session, token } = JSON.parse(await readFile(join(dataDir, 'session.json'), 'utf8'));
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !session || !/^[a-f0-9]{64}$/.test(token)) return;
    const base = 'http://127.0.0.1:' + port;
    const check = await fetch(base + '/api/session', { headers: { authorization: 'Discovery ' + discoveryProof(token) },
      redirect: 'error', signal: AbortSignal.timeout(patienceMs) });
    if (check.ok && (await check.json()).session === session) return { base, token };
  } catch (error) {
    // A port nothing listens on refuses at once. One that takes the connection and says nothing is busy.
    if (error.name === 'TimeoutError' && patienceMs < BUSY_MS) return running(dataDir, BUSY_MS);
  }
}
const BUSY_MS = 15000;
const STARTING_MS = 30000;

// The Studio another program holds the data folder with, once it says where it listens.
async function started(dataDir) {
  for (const until = Date.now() + STARTING_MS; Date.now() < until;) {
    const found = await running(dataDir);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

// Starting a runtime for every call took seconds, so a connector keeps the one it started. It is not
// published, so a Studio that opens is found first and takes over.
const KEPT_IDLE_MS = 10 * 60 * 1000;
let kept;

// A runtime reads its settings once, so changed settings mean a new one.
const settingsOf = (dataDir) => readFile(join(dataDir, 'config.json'), 'utf8').catch(() => '');

async function retire(entry) {
  entry.retired = true;
  if (kept === entry) kept = undefined;
  clearTimeout(entry.timer);
  if (!entry.users) await (await entry.ready.catch(() => null))?.dispose();
}

export async function releaseRuntime() {
  if (kept) await retire(kept);
}

async function headless(context) {
  const launch = async () => {
    const token = randomBytes(32).toString('hex');
    const runtime = await start({ ...context, headless: true, apiToken: token, listen: { host: '127.0.0.1', port: 0 }, signal: new AbortController().signal });
    return { base: 'http://127.0.0.1:' + runtime.port, token, dispose: () => runtime.dispose() };
  };
  if (!context.keep) {
    const runtime = await launch();
    return { connection: runtime, release: runtime.dispose };
  }
  const settings = await settingsOf(context.dataDir);
  if (kept && (kept.dataDir !== context.dataDir || (kept.settings !== undefined && kept.settings !== settings))) await retire(kept);
  if (!kept) {
    const entry = { dataDir: context.dataDir, users: 0 };
    // Starting may itself tidy the settings file, so it is read again once the runtime is up.
    entry.ready = launch().then(async (runtime) => { entry.settings = await settingsOf(context.dataDir); return runtime; });
    kept = entry;
  }
  const entry = kept;
  entry.users += 1;
  clearTimeout(entry.timer);
  const release = async () => {
    entry.users -= 1;
    if (entry.users) return;
    if (entry.retired) await (await entry.ready.catch(() => null))?.dispose();
    else {
      entry.timer = setTimeout(() => retire(entry), KEPT_IDLE_MS);
      entry.timer.unref?.();
    }
  };
  try {
    return { connection: await entry.ready, release };
  } catch (error) {
    await release();
    await retire(entry);
    throw error;
  }
}

export async function execute(context, name, args = {}, meta = {}) {
  if (name === 'list') return describe();
  const bindingKeys = args && typeof args === 'object' ? bindingStray(args, actionFields(name)) : [];
  if (bindingKeys.length && !BOUND_ACTIONS.includes(name)) {
    throw Object.assign(new Error(name + ' cannot be bound to the musician\'s selection, so ' + bindingKeys.join(', ') + ' would be ignored and it would run unbound. Only midi and command take live. Nothing was run.'), { code: 'live_unsupported' });
  }
  const request = endpoint(name, args);
  if (!context.dataDir) throw new Error('Set PAWMUSIC_STUDIO_DATA to your Studio data directory.');
  // Keep the session that acknowledged this change, even if discovery changes mid-call.
  let connection = meta.liveStudio ?? await running(context.dataDir);
  let release;
  if (!connection) {
    if (name === 'worker.local.start') throw new Error('Start paw.py session serve to keep the local generation worker running across calls.');
    ({ connection, release } = await headless(context));
  } else await releaseRuntime();
  try {
    const { base, token } = connection;
    const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...learnHeaders(meta) };
    if (meta.writer) headers['x-pawmusic-writer'] = meta.writer;
    if (meta.agent) headers['x-pawmusic-agent'] = encodeURIComponent(meta.agent);
    if (meta.traced) headers['x-pawmusic-traced'] = '1';
    if (name === 'get.audio') headers.range = 'bytes=' + (args.offset || 0) + '-' + ((Number(args.offset) || 0) + 65535);
    const res = await fetch(base + request.path, { headers, method: request.method, body: request.body, redirect: 'error' });
    if (name === 'get.audio' && res.ok) return { range: res.headers.get('content-range'), base64: Buffer.from(await res.arrayBuffer()).toString('base64') };
    if (name === 'get.midi.check.audio' && res.ok) return { base64: Buffer.from(await res.arrayBuffer()).toString('base64') };
    const result = await res.json();
    if (!res.ok) throw Object.assign(new Error(result.error?.message || 'Studio request failed.'), { code: result.error?.code });
    return result;
  } finally { await release?.(); }
}

// Own only the listener we create. Reusing the Mini App or CLI must never
// give the connector permission to shut that other session down.
export async function openStudio(context) {
  if (!context.dataDir) throw new Error('Set PAWMUSIC_STUDIO_DATA to a local Studio settings directory.');
  let current = await running(context.dataDir);
  if (current) return { url: current.base + '/dashboard' };
  // Of two programs that open at once, one gets the data folder and the other joins it.
  const claim = await claimStudio(context.dataDir);
  current = claim ? await running(context.dataDir) : await started(context.dataDir);
  if (current) {
    claim?.();
    return { url: current.base + '/dashboard' };
  }
  let runtime;
  try {
    runtime = await start({ ...context, claim, listen: { host: '127.0.0.1', port: 0 }, signal: new AbortController().signal });
  } catch (error) {
    claim?.();
    throw error;
  }
  return { url: 'http://127.0.0.1:' + runtime.port + '/dashboard', dispose: runtime.dispose };
}

async function savedOpen(dataDir) {
  try {
    const raw = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

// Open the desktop window or the browser dashboard, as the call, environment,
// saved setting or browser default chooses. A window fallback in auto mode
// returns the link beside the reason; window mode never falls back.
export async function openStudioView(context, options = {}) {
  if (!context.dataDir) throw new Error('Set PAWMUSIC_STUDIO_DATA to a local Studio settings directory.');
  const {
    view, song, env = process.env, platform = process.platform, pathExists, readText,
    checkTimeoutMs, openTimeoutMs, spawnProcess, openBrowser = () => openStudio(context),
  } = options;
  let songId;
  if (song !== undefined && song !== null) {
    if (typeof song !== 'string' || !song.trim()) throw new Error('song must be a song id.');
    songId = song.trim();
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(songId) || songId.startsWith('-')) throw new Error('Invalid song id.');
  }
  const setting = await savedOpen(context.dataDir);
  const choice = chooseOpenView({ view, env, config: setting });
  const browser = async () => {
    const opened = await openBrowser();
    const result = { url: songId ? opened.url + '?song=' + encodeURIComponent(songId) : opened.url };
    if (opened.dispose) result.dispose = opened.dispose;
    return result;
  };
  if (choice === 'browser') return browser();
  if (choice === 'auto' && platform !== 'win32') {
    const fallback = await browser();
    return { opened: 'browser', ...fallback, code: 'not_windows', message: 'The desktop window is only available on Windows.' };
  }
  const development = typeof env?.PAWMUSIC_WINDOW === 'string' && env.PAWMUSIC_WINDOW.trim();
  if (choice === 'window' && platform !== 'win32' && !development) {
    const error = new Error('The desktop window is only available on Windows.');
    error.code = 'not_windows';
    throw error;
  }
  const win = await openWindowProgram({
    dataDir: resolve(context.dataDir), song: songId, env, platform, pathExists, readText, checkTimeoutMs, openTimeoutMs, spawnProcess,
  });
  if (win.ok) return { opened: 'window', window: win.window, port: win.port };
  if (choice === 'window') {
    const error = new Error(win.message);
    error.code = win.code;
    throw error;
  }
  const fallback = await browser();
  return { opened: 'browser', ...fallback, code: win.code, message: win.message };
}

export async function serve(context) {
  const { url, dispose } = await openStudio(context);
  process.stdout.write(url + '\n');
  if (dispose) {
    process.once('SIGINT', dispose);
    process.once('SIGTERM', dispose);
  }
}
