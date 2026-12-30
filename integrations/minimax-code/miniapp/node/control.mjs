import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { HttpError } from './lib.mjs';
import { controls } from '../client/actions.mjs';

function equal(value, expected) {
  const bytes = Buffer.from(value || '');
  const other = Buffer.from(expected);
  return bytes.length === other.length && timingSafeEqual(bytes, other);
}

const CLIENT_ID = /^[A-Za-z0-9-]{8,64}$/;
const LEGACY_CLIENT = '';
const ACTIVE_MS = 5000;
const SILENT_MS = 10000;
const FORGET_MS = 10 * 60 * 1000;
const COMMAND_MS = 120000;
const SWEEP_MS = 250;

// Verify the listener named in a potentially stale session file without
// giving that port a credential usable on any other route.
export function discoveryProof(token) {
  return createHmac('sha256', token).update('studio-discovery').digest('hex');
}

const run = promisify(execFile);

// A Windows system program by its full path. Node looks a bare name up in the working folder and PATH,
// where another program of that name can come first: started from Git Bash, "whoami" is the Unix one.
function systemTool(name) {
  const root = process.env.SystemRoot;
  const found = root && isAbsolute(root) && existsSync(join(root, 'System32', name));
  return join(found ? root : 'C:\\Windows', 'System32', name);
}

// The saved form of an ACL names accounts by SID in every language, except a few well-known ones by two
// letters. It passes only if inheritance is off and every entry that grants access names this account.
function onlyThisAccount(saved, sid) {
  const acl = /^D:([A-Z_]*)((?:\([^()]*\))+)(?:S:.*)?$/m.exec(saved.replace(/\r/g, ''));
  if (!acl || !acl[1].includes('P')) return false;
  const names = [sid, ...(sid.endsWith('-500') ? ['LA'] : [])];
  const granting = acl[2].slice(1, -1).split(')(').map((entry) => entry.split(';')).filter((entry) => !entry[0].startsWith('D'));
  return granting.length > 0 && granting.every((entry) => names.includes(entry[5]));
}

// Node maps mode to the read-only attribute on Windows and leaves the inherited
// ACL, so every local account could read and rewrite the bearer token. This is
// hardening only: a machine without these tools keeps the inherited ACL and the
// operator keeps the data folder private instead.
async function restrictToCurrentUser(file) {
  let step = 'whoami';
  const saved = file + '.acl';
  try {
    const { stdout } = await run(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8' });
    const sid = /"(S-1-[0-9-]+)"[^\r\n]*$/.exec(stdout.trim());
    if (!sid) throw new Error('The current account could not be identified.');
    step = 'icacls';
    const icacls = systemTool('icacls.exe');
    await run(icacls, [file, '/inheritance:r', '/grant:r', '*' + sid[1] + ':(F)'], { windowsHide: true });
    step = 'verify';
    await run(icacls, [file, '/save', saved], { windowsHide: true });
    const bytes = await readFile(saved);
    if (!onlyThisAccount(bytes.toString(bytes.includes(0) ? 'utf16le' : 'utf8'), sid[1])) {
      throw new Error('Other accounts can still open the file.');
    }
  } catch (error) {
    error.step = step;
    throw error;
  } finally {
    await unlink(saved).catch(() => {});
  }
}

export function dashboard(dataDir, token = randomBytes(32).toString('hex'), logger = null) {
  const file = join(dataDir, 'session.json');
  const session = randomUUID();
  const browser = randomBytes(32).toString('hex');
  // For another window of the person's own (a desktop app): what it writes is theirs, not the agent's. It
  // is kept apart from the connector's token, which never claims it. A headless runtime serves only the
  // connector, so it has none.
  const person = randomBytes(32).toString('hex');
  const personFile = join(dataDir, 'window.json');
  function authorize(request, response, path, headless) {
    const port = request.socket.localPort;
    const host = request.headers.host;
    const site = request.headers['sec-fetch-site'];
    const origin = request.headers.origin;
    const hostLines = request.rawHeaders.filter((name, index) => index % 2 === 0 && String(name).toLowerCase() === 'host').length;
    if (!['127.0.0.1:', 'localhost:', '[::1]:'].some((prefix) => host === prefix + port)
        || hostLines !== 1 || !request.url.startsWith('/') || request.url.startsWith('//')) {
      throw new HttpError(403, 'invalid_host', 'Use the local Studio address.');
    }
    if ((origin !== undefined && origin !== 'http://' + host) || (site && !['none', 'same-origin'].includes(site))) {
      throw new HttpError(403, 'cross_origin', 'Cross-origin requests are refused.');
    }
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const cookie = 'pawstudio_' + port + '=' + browser;
    // The native Mini App navigates to a fixed URL. Issue a browser-only,
    // per-listener credential on document navigation, never on a fetch.
    if (!headless && path === '/dashboard' && request.method === 'GET'
        && (site === 'none' || site === 'same-origin')
        && request.headers['sec-fetch-mode'] === 'navigate'
        && ['document', 'iframe'].includes(request.headers['sec-fetch-dest'])) {
      response.setHeader('Set-Cookie', cookie + '; HttpOnly; SameSite=Strict; Path=/api');
    }
    if (!path.startsWith('/api/')) return;
    if (path === '/api/session' && request.method === 'GET'
        && equal(request.headers.authorization, 'Discovery ' + discoveryProof(token))) return;
    if (equal(request.headers.authorization, 'Bearer ' + token)) return;
    if (!headless && equal(request.headers.authorization, 'Window ' + person)) return;
    // Cookies are scoped by hostname, not port. Require same-origin metadata
    // for every cookie-authenticated request, including media byte ranges.
    if (!headless && site === 'same-origin'
        && (request.headers.cookie || '').split(';').some((item) => equal(item.trim(), cookie))) return;
    throw new HttpError(401, 'unauthorized', 'Open the local Studio dashboard to start a session.');
  }
  const waiting = new Map();
  const clients = new Map();
  let clientOrder = 0;
  let useOrder = 0;
  let sweepTimer = null;

  async function writeSecret(path, value) {
    const tmp = path + '.' + session;
    // Windows permissions are fixed after creation, so the secret is written
    // only after that window has closed.
    await writeFile(tmp, '', { mode: 0o600, flag: 'wx' });
    if (process.platform === 'win32') {
      try {
        await restrictToCurrentUser(tmp);
      } catch (error) {
        // Never the message: it holds the command line, and with it the account's folder.
        logger?.warn('studio.session.acl_not_applied', { step: error.step, code: error.code || error.name });
      }
    }
    await writeFile(tmp, JSON.stringify(value));
    await rename(tmp, path);
  }
  async function publish(port, headless = false) {
    await writeSecret(file, { port, session, token });
    if (!headless) await writeSecret(personFile, { port, session, key: person });
  }
  function who(target) {
    return target.kind === 'window' ? 'The desktop window' : 'A Studio page';
  }
  function prune(now) {
    for (const [key, client] of clients) {
      if (now - client.lastSeen >= FORGET_MS && !client.current && client.queue.length === 0) clients.delete(key);
    }
  }
  function stopSweep() {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }
  function ensureSweep() {
    if (!sweepTimer) sweepTimer = setInterval(() => sweep(Date.now()), SWEEP_MS);
  }
  function sweep(now) {
    if (!waiting.size) {
      stopSweep();
      prune(now);
      return;
    }
    for (const target of [...waiting.values()]) {
      if (target.done) continue;
      const request = target.request;
      const client = clients.get(target.clientKey);
      const last = Math.max(request.createdAt, client ? client.lastSeen : request.createdAt);
      if (now - last >= SILENT_MS) finishTarget(target, { status: 'gone' });
      else if (now - request.createdAt >= COMMAND_MS) finishTarget(target, { status: 'error', error: 'The dashboard did not acknowledge the command.' });
    }
    if (!waiting.size) stopSweep();
    prune(now);
  }
  function settleOne(request, outcome) {
    if (request.settled) return;
    request.settled = true;
    if (outcome.status === 'ok') request.resolve(outcome.result);
    else if (outcome.status === 'gone') request.reject(new HttpError(409, 'control_failed', who(outcome.target) + ' stopped answering.'));
    else request.reject(new HttpError(409, 'control_failed', outcome.error));
  }
  function settleFlush(request) {
    if (request.settled) return;
    request.settled = true;
    const errors = request.outcomes.filter((outcome) => outcome.status === 'error');
    if (errors.length) {
      const messages = errors.map((outcome) => who(outcome.target) + ' could not save its pending edits: ' + outcome.error);
      request.reject(new HttpError(409, 'control_failed', messages.join(' ')));
      return;
    }
    const ok = request.outcomes.find((outcome) => outcome.status === 'ok');
    request.resolve(ok ? ok.result : undefined);
  }
  function settleAll(request) {
    if (request.settled) return;
    request.settled = true;
    const byTarget = new Map(request.outcomes.map((outcome) => [outcome.target, outcome]));
    request.resolve(request.targets.map((target) => {
      const outcome = byTarget.get(target);
      return outcome?.status === 'ok' ? { ok: true, result: outcome.result } : { ok: false, error: outcome?.error ?? null };
    }));
  }
  function settleComparePause(request) {
    if (request.settled) return;
    request.settled = true;
    const comparing = request.outcomes.filter((outcome) => outcome.status === 'ok' && outcome.result?.open === true);
    if (comparing.length) {
      const candidates = comparing.map((outcome) => clients.get(outcome.target.clientKey)).filter(Boolean);
      const chosenClient = candidates.length ? selectPrimary(candidates, request.body.id) : null;
      const chosen = (chosenClient && comparing.find((outcome) => outcome.target.clientKey === chosenClient.key)) || comparing[0];
      request.resolve(chosen.result);
      return;
    }
    const primary = request.outcomes.find((outcome) => outcome.target.clientKey === request.primaryKey);
    if (!primary) {
      request.reject(new HttpError(409, 'control_failed', 'No Studio client answered.'));
    } else if (primary.status === 'ok') {
      request.resolve(primary.result);
    } else if (primary.status === 'gone') {
      request.reject(new HttpError(409, 'control_failed', who(primary.target) + ' stopped answering.'));
    } else {
      request.reject(new HttpError(409, 'control_failed', primary.error));
    }
  }
  function finishTarget(target, outcome) {
    if (target.done) return;
    target.done = true;
    waiting.delete(target.id);
    const client = clients.get(target.clientKey);
    if (client) {
      if (client.current === target) client.current = null;
      const index = client.queue.indexOf(target);
      if (index >= 0) client.queue.splice(index, 1);
    }
    const request = target.request;
    request.outcomes.push({ target, ...outcome });
    if (request.kind === 'one') settleOne(request, { target, ...outcome });
    else if (request.kind === 'every') {
      if (target.clientKey === request.primaryKey && !request.primarySettled) {
        request.primarySettled = true;
        settleOne(request, { target, ...outcome });
      }
    } else if (request.kind === 'flush' && request.outcomes.length === request.targets.length) settleFlush(request);
    else if (request.kind === 'all' && request.outcomes.length === request.targets.length) settleAll(request);
    else if (request.kind === 'comparePause' && request.outcomes.length === request.targets.length) settleComparePause(request);
    if (!waiting.size) stopSweep();
  }
  function addTarget(request, client) {
    const target = { id: randomUUID(), request, clientKey: client.key, kind: client.kind, delivered: false, done: false };
    request.targets.push(target);
    client.queue.push(target);
    waiting.set(target.id, target);
    ensureSweep();
    return target;
  }
  function createRequest(kind, type, body, primaryKey, createdAt) {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { kind, type, body, primaryKey, createdAt, targets: [], outcomes: [], settled: false, primarySettled: false, resolve, reject, promise };
  }
  function activeClients(now) {
    const list = [];
    for (const client of clients.values()) if (now - client.lastSeen < ACTIVE_MS) list.push(client);
    return list;
  }
  // A client on screen with the song comes first, then any on screen, then one that doesn't say
  // (it isn't taken for hidden), then a hidden one.
  function onScreen(client, song) {
    if (client.visible === undefined) return 1;
    if (!client.visible) return 0;
    return !song || client.song === song ? 3 : 2;
  }
  function selectPrimary(clients, song) {
    const best = Math.max(...clients.map((client) => onScreen(client, song)));
    const active = clients.filter((client) => onScreen(client, song) === best);
    const used = active.filter((client) => client.lastUsedAt !== undefined);
    if (used.length) {
      return used.reduce((best, client) => {
        if (client.lastUsedAt > best.lastUsedAt) return client;
        if (client.lastUsedAt === best.lastUsedAt && client.usedOrder > best.usedOrder) return client;
        return best;
      });
    }
    const windows = active.filter((client) => client.kind === 'window');
    const pool = windows.length ? windows : active;
    return pool.reduce((best, client) => (client.connectedOrder > best.connectedOrder ? client : best));
  }
  function parseIdle(value) {
    if (value === undefined || value === null || value === '') return undefined;
    const idle = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(idle) || idle < 0) throw new HttpError(400, 'invalid_value', 'idle must be a non-negative number of milliseconds.');
    return idle;
  }
  function parseVisible(value) {
    if (value === undefined || value === null || value === '') return undefined;
    if (!['1', '0'].includes(value)) throw new HttpError(400, 'invalid_value', 'visible must be 1 or 0.');
    return value === '1';
  }
  function readNext(options) {
    const keepalive = options.keepalive === true || options.keepalive === '1';
    const rawClient = options.client;
    const hasClient = rawClient !== undefined && rawClient !== null && rawClient !== '';
    let clientKey = LEGACY_CLIENT;
    let kind = 'page';
    if (hasClient) {
      clientKey = String(rawClient);
      if (!CLIENT_ID.test(clientKey)) throw new HttpError(400, 'invalid_value', 'client must be 8 to 64 letters, digits or hyphens.');
      kind = options.kind === undefined || options.kind === null || options.kind === '' ? 'page' : String(options.kind);
      if (!['page', 'window'].includes(kind)) throw new HttpError(400, 'invalid_value', 'kind must be page or window.');
    }
    return { clientKey, kind, hasClient, keepalive, idle: parseIdle(options.idle), visible: parseVisible(options.visible), song: options.song || undefined };
  }
  async function close() {
    const requests = new Set();
    for (const target of waiting.values()) requests.add(target.request);
    for (const request of requests) {
      if (request.settled) continue;
      request.settled = true;
      request.reject(new HttpError(409, 'control_failed', 'Studio closed.'));
    }
    for (const target of waiting.values()) target.done = true;
    waiting.clear();
    stopSweep();
    for (const client of clients.values()) {
      client.queue.length = 0;
      client.current = null;
    }
    clients.clear();
    for (const path of [file, personFile]) {
      try {
        if (JSON.parse(await readFile(path, 'utf8')).session === session) await unlink(path);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  // A client busy with a long request sends keepalives, which only mark it present. A client
  // without an id is an old page and shares the legacy page slot.
  function next(options = {}) {
    if (typeof options === 'boolean') options = { keepalive: options };
    const now = Date.now();
    const { clientKey, kind, hasClient, keepalive, idle, visible, song } = readNext(options);
    sweep(now);
    prune(now);
    let client = clients.get(clientKey);
    if (!client) {
      client = { key: clientKey, kind, connectedAt: now, connectedOrder: ++clientOrder, lastSeen: now, lastUsedAt: undefined, usedOrder: 0, queue: [], current: null };
      clients.set(clientKey, client);
    } else {
      client.lastSeen = now;
      if (hasClient) client.kind = kind;
    }
    client.visible = visible;
    client.song = song;
    if (idle !== undefined) {
      client.lastUsedAt = now - idle;
      client.usedOrder = ++useOrder;
    }
    if (keepalive || client.current) return {};
    while (client.queue.length) {
      const target = client.queue.shift();
      if (target.done) continue;
      target.delivered = true;
      client.current = target;
      return { id: target.id, type: target.request.type, body: target.request.body };
    }
    return {};
  }
  function forget(clientKey) {
    const client = clients.get(clientKey);
    if (!client) return false;
    clients.delete(clientKey);
    const targets = [];
    if (client.current) targets.push(client.current);
    targets.push(...client.queue);
    client.current = null;
    client.queue.length = 0;
    for (const target of targets) {
      if (!target.done) finishTarget(target, { status: 'gone' });
    }
    return true;
  }
  // A page or the window may say goodbye, only for the client id it polled and wrote with: the window
  // with its own sign-in, a page without it.
  function bye(raw, from, window = false) {
    const key = typeof raw === 'string' ? raw : '';
    if (!CLIENT_ID.test(key) || (from !== undefined && from !== key)) return false;
    const client = clients.get(key);
    if (!client || (client.kind === 'window') !== window) return false;
    return forget(key);
  }
  // A busy tab can miss the BroadcastChannel reply window. Never bind a selection
  // when the broker has more visible pages than the dashboard accounted for.
  // Count pages only. The desktop window also polls, but cannot host a second roll.
  function visiblePages(active) {
    return active.filter((client) => client.kind === 'page' && client.visible === true).length;
  }
  function checkedContext(request, result, now) {
    if (request.type !== 'context' || request.body.action !== 'read' || !result || typeof result !== 'object') return result;
    const expected = Math.max(request.pages ?? 0, visiblePages(activeClients(now)));
    const other = Array.isArray(result.otherTabs) ? result.otherTabs : [];
    const accounted = Number(result.tab?.visible === true) + other.filter((tab) => tab?.visible === true).length;
    if (expected < 2 || accounted >= expected) return result;
    const reasons = Array.isArray(result.ambiguity) ? result.ambiguity : [];
    return { ...result, ambiguity: [...new Set([...reasons, 'another-studio-tab'])] };
  }
  function reply(body = {}) {
    const payload = body && typeof body === 'object' ? body : {};
    const now = Date.now();
    const target = waiting.get(payload.id);
    if (!target?.delivered || target.done) return false;
    sweep(now);
    prune(now);
    if (target.done) return false;
    const provided = payload.client;
    const clientKey = provided === undefined || provided === null || provided === '' ? LEGACY_CLIENT : String(provided);
    if (clientKey !== target.clientKey) return false;
    const client = clients.get(target.clientKey);
    if (client) {
      client.lastSeen = now;
      if (client.current === target) client.current = null;
    }
    if (payload.error) finishTarget(target, { status: 'error', error: String(payload.error) });
    else finishTarget(target, { status: 'ok', result: checkedContext(target.request, payload.result, now) });
    return true;
  }
  function dispatch(type, body, options = {}) {
    if (!controls[type]?.includes(body.action)) throw new HttpError(400, 'invalid_value', 'Unknown ' + type + ' action.');
    const now = Date.now();
    sweep(now);
    prune(now);
    const active = activeClients(now);
    if (!active.length) return null;
    if (body.action === 'flush') {
      const requested = typeof options === 'string' ? options : options?.except ?? options?.writer ?? options?.client ?? '';
      const writer = typeof requested === 'string' && CLIENT_ID.test(requested) ? requested : '';
      const targets = active.filter((client) => !writer || client.key !== writer);
      if (!targets.length) return null;
      const request = createRequest('flush', type, body, null, now);
      for (const client of targets) addTarget(request, client);
      return request.promise;
    }
    if (options?.all === true) {
      const request = createRequest('all', type, body, null, now);
      for (const client of active) addTarget(request, client);
      return request.promise;
    }
    const primary = selectPrimary(active, body.id);
    if (body.action === 'stop' || body.action === 'pause') {
      const kind = type === 'compare' && body.action === 'pause' ? 'comparePause' : 'every';
      const request = createRequest(kind, type, body, primary.key, now);
      for (const client of active) addTarget(request, client);
      return request.promise;
    }
    const request = createRequest('one', type, body, primary.key, now);
    if (type === 'context' && body.action === 'read') request.pages = visiblePages(active);
    addTarget(request, primary);
    return request.promise;
  }
  // The actor follows the credential: a bearer token is the connector, the
  // window key is the person elsewhere, a browser cookie is the user. A client
  // header cannot claim any of them.
  function actor(request) {
    if (equal(request.headers.authorization, 'Bearer ' + token)) return 'agent';
    return equal(request.headers.authorization, 'Window ' + person) ? 'window' : 'user';
  }
  return { session, actor, authorize, publish, next, reply, bye, dispatch, close };
}
