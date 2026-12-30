import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir, uptime } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { accentPreset } from '../client/accent-presets.js';

// When a helper last found pawmusic's files changed under it (0: never, since this process started).
export const updates = { at: 0 };

// Whether the song writes of one request left Undo anything to take back, as the helper saw it under the
// song's lock. The next journal entry of that request says so.
export const writing = new AsyncLocalStorage();

// Who the running request writes for. Every helper request and job made for it says so, and the song's
// history records it.
export const author = new AsyncLocalStorage();

function noteWrite(data) {
  const seen = writing.getStore();
  // The history steps a write added, for the journal row that describes it.
  if (seen && Array.isArray(data?.steps) && (typeof data.unchanged === 'boolean' || data.took_back)) (seen.steps ??= []).push(...data.steps);
  if (typeof data?.unchanged !== 'boolean') return data;
  const { unchanged, ...rest } = data;
  if (seen) {
    seen.wrote = true;
    seen.changed ||= !unchanged;
  }
  return rest;
}

export const SAFE = /^[A-Za-z0-9._-]{1,80}$/;
// What the engine keeps as a track name and a file name inside a song: free text with spaces, as long
// as it stays one name on Windows and never leaves the song folder.
export const NAME_RULE = 'A name is 1 to 80 characters, without / \\ : * ? " < > | or control characters, '
  + 'not starting with space, dot or dash or ending with space or dot, without .. and not a Windows device name like CON.';
const BAD_NAME_CHARS = /[\u0000-\u001f\u007f<>:"/\\|?*]/;
// Windows also reads a device behind an extension, with spaces before it, and with a superscript digit.
const RESERVED_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])\s*(?:\.|$)/i;
export const NOTHING_TO_UNDO = 'Nothing was changed, so there is nothing to undo.';
export function isName(value, limit = 80) {
  return typeof value === 'string' && value.length >= 1 && value.length <= limit
    && !BAD_NAME_CHARS.test(value) && !/^[\s.-]|[\s.]$/.test(value) && !value.includes('..') && !RESERVED_NAME.test(value);
}
export const AUDIO_KINDS = ['master', 'master_ai', 'stem', 'return', 'raw', 'raw_return', 'version'];
const HELPER_TIMEOUT_MS = 30000;
const HELPER_LINE_MAX = 132 * 1024 * 1024;
const HELPER_READY_MS = 30000;
const STATUS_FOR = {
  invalid_name: 400,
  invalid_value: 400,
  answer_too_large: 500,
  unknown_argument: 400,
  unsafe_song: 409,
  unsaved_changes: 409,
  unknown_command: 400,
  song_missing: 404,
  render_missing: 404,
  audio_missing: 404,
  audio_not_listed: 404,
  audio_outside: 400,
  unknown_track: 404,
  unknown_setting: 404,
  unknown_proposal: 404,
  not_midi: 400,
  midi_missing: 404,
  track_locked: 409,
  track_exists: 409,
  name_taken: 409,
  stale_context: 409,
  stale_channel: 409,
  no_change: 409,
  changed_since_read: 409,
  revision_required: 409,
  live_payload_outside: 409,
  song_busy: 409,
  midi_conflict: 409,
  midi_timing: 409,
  words_missing: 409,
  note_check_missing: 409,
  setup_needed: 409,
  download_failed: 502,
  policy_blocked: 403,
  no_data_dir: 503,
  engine_unavailable: 503,
  engine_missing: 500,
  engine_import_failed: 500,
  song_unreadable: 500,
  render_unreadable: 500,
  helper_failed: 500,
  engine_updated: 503,
  job_failed: 502,
  undo_refused: 409,
};

export class HttpError extends Error {
  constructor(status, code, message, detail = '') {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function helperError(error) {
  const status = STATUS_FOR[error.code] ?? 500;
  return new HttpError(status, error.code ?? 'helper_failed', error.message ?? 'The engine helper failed.', error.detail ?? '');
}

export function slug(input) {
  const base = basename(input).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return base && SAFE.test(base) ? base : 'song';
}

export function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new HttpError(500, 'config_invalid', 'The studio configuration is not an object.');
  const engine = typeof raw.engine === 'string' ? raw.engine.trim() : '';
  if (!engine) throw new HttpError(500, 'config_invalid', 'The studio configuration has no engine folder.');
  const python = typeof raw.python === 'string' && raw.python.trim() ? raw.python.trim() : '';
  const songs = [];
  const seen = new Set();
  for (const item of Array.isArray(raw.songs) ? raw.songs : []) {
    const dir = typeof item?.dir === 'string' ? item.dir.trim() : '';
    if (!dir) continue;
    let id = typeof item.id === 'string' && SAFE.test(item.id) ? item.id : slug(dir);
    let n = 2;
    while (seen.has(id)) id = slug(dir) + '-' + n++;
    seen.add(id);
    songs.push({ id, dir });
  }
  const plugins = (Array.isArray(raw.plugins) ? raw.plugins : []).map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean).slice(0, 16);
  const accent = accentPreset(raw.accent);
  const open = typeof raw.open === 'string' && raw.open.trim() ? raw.open.trim() : '';
  const normalized = { engine, python, songs, plugins, accent };
  if (open) normalized.open = open;
  if (raw.licence && typeof raw.licence === 'object' && !Array.isArray(raw.licence)) normalized.licence = raw.licence;
  return normalized;
}

export function pythonFor(config) {
  return config.python || join(config.engine, '.venv', 'Scripts', 'python.exe');
}

/**
 * The venv launcher (Scripts\\python.exe) starts a second interpreter. A detached launcher has no
 * console, so that child gets a fresh console window. Start the base interpreter directly instead,
 * with the launcher's environment variable, so the venv stays active and no window appears.
 */
export async function interpreterFor(python) {
  try {
    const cfg = await readFile(join(dirname(python), '..', 'pyvenv.cfg'), 'utf8');
    const home = /^home\s*=\s*(.+)$/m.exec(cfg);
    if (!home) return { command: python, env: {} };
    const base = join(home[1].trim(), 'python.exe');
    await stat(base);
    return { command: base, env: { __PYVENV_LAUNCHER__: python } };
  } catch {
    return { command: python, env: {} };
  }
}

export async function loadConfig({ dataDir, pluginRoot, logger }) {
  let config = null;
  let save = async () => {};
  if (dataDir) {
    const configPath = join(dataDir, 'config.json');
    await mkdir(dataDir, { recursive: true });
    try {
      config = normalizeConfig(JSON.parse(await readFile(configPath, 'utf8')));
    } catch {
      config = null;
    }
    // Every save writes its own temporary file and then replaces the target atomically, so two
    // writers cannot consume each other's file and lose a save.
    save = async (next) => {
      const tmp = configPath + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
        await rename(tmp, configPath);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
    };
  }
  if (!config) {
    try {
      const seed = await readFile(join(pluginRoot, 'miniapp/node/seed-config.json'), 'utf8');
      config = normalizeConfig(JSON.parse(seed));
      if (dataDir) {
        await save(config);
        logger?.info('studio.config.seeded');
      }
    } catch (error) {
      config = { engine: '', python: '', songs: [] };
      logger?.warn('studio.config.missing', { message: String(error && error.message) });
    }
  }
  return { config, save };
}

export class Helper {
  constructor({ pluginRoot, config, logger, lifetime }) {
    this.pluginRoot = pluginRoot;
    this.lifetime = lifetime;
    this.config = config;
    this.logger = logger;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = '';
    this.starting = null;
    this.onReady = null;
    this.readySettlers = new Map();
    this.workers = new Map();
  }

  checkLifetime() {
    // A late response or save check must not relaunch a worker in a Studio that already closed.
    if (this.lifetime?.aborted) throw new HttpError(503, 'helper_stopped', 'The engine helper was stopped.');
  }

  async ensure() {
    this.checkLifetime();
    if (this.child) return;
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
  }

  async start() {
    this.disposed = false;
    const python = pythonFor(this.config());
    try {
      await stat(python);
    } catch {
      throw new HttpError(503, 'python_missing', 'The Python interpreter for the engine was not found.');
    }
    const { command, env: venvEnv } = await interpreterFor(python);
    this.checkLifetime();
    if (this.disposed) throw new HttpError(503, 'helper_stopped', 'The engine helper was stopped.');
    const script = join(this.pluginRoot, 'miniapp/node/pawmusic_helper.py');
    const child = spawn(command, ['-B', script, '--serve'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', ...venvEnv,
        PAWMUSIC_TRUSTED_PLUGIN_DIRS: JSON.stringify(this.config().plugins || []) },
    });
    this.child = child;
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let onReady;
    let settled = false;
    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const settleReady = (error) => {
      if (settled) return;
      settled = true;
      this.readySettlers.delete(child);
      if (this.onReady === onReady) this.onReady = null;
      if (error) rejectReady(error);
      else resolveReady();
    };
    onReady = { resolve: () => settleReady(null), reject: (error) => settleReady(error) };
    this.onReady = onReady;
    this.readySettlers.set(child, settleReady);
    child.stdout.on('data', (chunk) => { buffer = this.onStdout(child, buffer, chunk); });
    child.stderr.on('data', () => {});
    child.on('error', () => {
      const error = new HttpError(503, 'helper_spawn_failed', 'The engine helper could not be started.');
      if (this.child === child) this.child = null;
      this.failAll(error, child);
      settleReady(error);
    });
    const stopped = (code) => {
      const error = new HttpError(503, 'helper_exited', 'The engine helper stopped.');
      if (this.child === child) {
        this.child = null;
        this.logger?.warn('studio.helper.exited', { code: code ?? null });
      }
      this.failAll(error, child);
      settleReady(error);
    };
    // A retiring helper's last answers can still be on their way when it exits, so it is closed first.
    child.on('exit', (code) => { if (!child.retired) stopped(code); });
    child.on('close', (code) => { if (child.retired) stopped(code); });
    const timer = setTimeout(() => {
      this.stopChild(child);
      settleReady(new HttpError(503, 'helper_timeout', 'The engine helper did not become ready.'));
    }, HELPER_READY_MS);
    try {
      await ready;
    } finally {
      clearTimeout(timer);
    }
    this.logger?.info('studio.helper.started');
  }

  onStdout(child, buffer, chunk) {
    buffer += chunk;
    // The helper answers an oversized request with an error of its own; this only stops a runaway.
    if (buffer.length > HELPER_LINE_MAX) {
      this.failAll(new HttpError(503, 'helper_protocol', 'The engine helper sent an oversized answer.'), child);
      this.stopChild(child);
      return '';
    }
    // Searching a long line again for every chunk of it would take far longer than reading it.
    if (!chunk.includes('\n')) return buffer;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.ready) {
        if (this.onReady) this.onReady.resolve();
        continue;
      }
      if (message.updated || message.error?.code === 'engine_updated') this.retire(child);
      const entry = this.pending.get(message.id);
      if (!entry) continue;
      this.pending.delete(message.id);
      this.startNext(child);
      if (message.ok) entry.resolve(message.data);
      else entry.reject(helperError(message.error ?? {}));
    }
    return buffer;
  }

  // The files changed under this helper. It finishes what it has and takes nothing new; the next
  // request starts a helper on the new files.
  retire(child) {
    if (this.child !== child) return;
    this.child = null;
    child.retired = true;
    child.stdin.end();
    updates.at = Date.now();
    this.logger?.warn('studio.helper.updated', {});
  }

  // The helper works on one request at a time, in the order sent. A request's time limit starts when
  // its turn comes, so one that only waited behind others does not end the helper for all of them.
  startNext(child) {
    for (const entry of this.pending.values()) {
      if (child && entry.child !== child) continue;
      if (!entry.timer) entry.start();
      break;
    }
  }

  failAll(error, child) {
    for (const [id, entry] of this.pending) {
      if (child && entry.child !== child) continue;
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  stopChild(child) {
    if (!child) return;
    try {
      child.stdin.end();
      child.kill();
    } catch (error) {
      if (error.code !== 'ESRCH') this.logger?.warn('studio.helper.stop_failed', { code: error.code });
    }
    if (this.child === child) this.child = null;
    const settle = this.readySettlers.get(child);
    if (settle) settle(new HttpError(503, 'helper_stopped', 'The engine helper was stopped.'));
  }

  async request(cmd, args = {}, timeoutMs = HELPER_TIMEOUT_MS) {
    const by = author.getStore();
    if (by) args = { ...args, actor: by };
    // A song write notes here that it began and that it saved, so a lost answer is not reported as a lost edit.
    const ack = args.song ? join(tmpdir(), 'paw-write-' + randomBytes(12).toString('hex')) : undefined;
    const sent = ack ? { ...args, ack } : args;
    try {
      try {
        return await this.send(cmd, sent, timeoutMs);
      } catch (error) {
        if (error.code !== 'restore_needed') throw error;
        await this.restore(args, error.detail);
        return await this.send(cmd, sent, timeoutMs);
      }
    } catch (error) {
      if (ack && ANSWER_LOST.has(error.code) && !this.disposed) throw await this.afterLoss(args, ack, error);
      throw error;
    } finally {
      if (ack) await Promise.all([rm(ack, { force: true }), rm(ack + '.done', { force: true })]).catch(() => {});
    }
  }

  // What became of a write whose helper ended before answering: the error that says it as it is.
  async afterLoss(args, ack, error) {
    const saved = new HttpError(503, 'saved_unanswered',
      'The change was saved, but the engine helper was restarted before it could answer. Do not make it again; reload the song.', error.code);
    if (await stat(ack + '.done').then(() => true, () => false)) return saved;
    const before = await readFile(ack, 'ascii').catch(() => '');
    if (!/^[0-9a-f]{16}$/.test(before)) return error; // it had not begun to write
    try {
      const { revision } = await this.requestDirect('song_revision', { engine: args.engine, song: args.song, settle: true }, HELPER_TIMEOUT_MS);
      if (revision !== before) return saved;
    } catch {
      return new HttpError(503, 'save_unknown', 'The engine helper was restarted while saving, and the song could not be checked. Reload it before making the change again.', error.code);
    }
    return new HttpError(error.status, error.code, error.message + ' Nothing was changed.', error.detail);
  }

  // Bringing track files back can take as long as a render, so it never uses a reader's worker or time budget.
  restore(args, tag) {
    const key = ['restore', args.song, tag].join('|');
    let worker = this.workers.get(key);
    if (!worker) {
      worker = new Helper(this);
      this.workers.set(key, worker);
      const owner = worker;
      owner.restored = owner.requestDirect('storage', { engine: args.engine, song: args.song, action: 'restore', tag }, 1860000)
        .finally(() => {
          owner.dispose();
          if (this.workers.get(key) === owner) this.workers.delete(key);
        });
    }
    return worker.restored;
  }

  async send(cmd, args, timeoutMs) {
    // A helper serves one request at a time. Never queue interactive reads
    // behind expensive writes, where a read timeout would kill both requests.
    if (!args.read && ['master_ai', 'master_candidates', 'version_prepare', 'version_prepare_pane', 'version_snapshot_tracks', 'snapshot', 'recover', 'command', 'export', 'clip_words_find', 'clip_words_download', 'clip_print', 'clip_listen_print', 'note_check', 'note_check_download', 'note_check_listen'].includes(cmd)) {
      const key = [cmd, args.song, args.ref].join('|');
      if (this.workers.has(key)) throw new HttpError(409, 'master_busy', 'This operation is already running.');
      const worker = new Helper(this);
      this.workers.set(key, worker);
      try {
        // Give the Python command its full 30 minutes plus validation and cleanup.
        const budget = cmd === 'master_candidates' ? 300000 : 1860000;
        return await worker.requestDirect(cmd, args, Math.max(timeoutMs, budget));
      } finally {
        worker.dispose();
        if (this.workers.get(key) === worker) this.workers.delete(key);
      }
    }
    return this.requestDirect(cmd, args, timeoutMs);
  }

  async requestDirect(cmd, args, timeoutMs) {
    try {
      return await this.sendOnce(cmd, args, timeoutMs);
    } catch (error) {
      // It ran nothing, so sending it again is safe.
      if (error.code !== 'engine_updated') throw error;
      return this.sendOnce(cmd, args, timeoutMs);
    }
  }

  async sendOnce(cmd, args, timeoutMs) {
    const startTimer = setTimeout(() => {
      this.stopChild(this.child);
    }, timeoutMs);
    if (typeof startTimer.unref === 'function') startTimer.unref();
    try {
      await this.ensure();
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError(503, 'helper_start_failed', 'The engine helper could not be started.');
    } finally {
      clearTimeout(startTimer);
    }
    this.checkLifetime();
    const child = this.child;
    if (!child) throw new HttpError(503, 'helper_stopped', 'The engine helper was stopped.');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry = {
        child,
        timer: null,
        start: () => {
          entry.timer = setTimeout(() => {
            this.pending.delete(id);
            this.stopChild(child);
            this.failAll(new HttpError(503, 'helper_restarting', 'The engine helper was restarted.'), child);
            reject(new HttpError(504, 'helper_timeout', 'The engine helper did not answer in time.'));
          }, timeoutMs);
        },
        resolve: (value) => {
          clearTimeout(entry.timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(entry.timer);
          reject(error);
        },
      };
      this.pending.set(id, entry);
      this.startNext(child);
      child.stdin.write(JSON.stringify({ id, cmd, args }) + '\n');
    }).then(noteWrite);
  }

  dispose() {
    for (const worker of this.workers.values()) worker.dispose();
    this.workers.clear();
    this.disposed = true;
    this.stopChild(this.child);
    this.failAll(new HttpError(503, 'helper_stopped', 'The engine helper was stopped.'));
  }
}

// The ways a request ends without its helper having answered it.
const ANSWER_LOST = new Set(['helper_timeout', 'helper_exited', 'helper_restarting', 'helper_protocol']);

const journalChains = new Map();
const journalFile = (dataDir, songId) => join(dataDir, 'journal', songId + '.jsonl');

// Every process that edits a song appends its journal row after the edit is saved, so a changed
// stamp means the song may have changed, whichever process wrote it.
export async function journalStamp(dataDir, songId) {
  try {
    const info = await stat(journalFile(dataDir, songId), { bigint: true });
    return info.ino + ':' + info.size + ':' + info.mtimeNs;
  } catch {
    return '';
  }
}

// Studio and every connected agent server are separate processes appending to one journal, and
// each appends its row after the engine helper has saved and let go of the song. A song edit that
// carries a ticket therefore has the helper write { ticket, pid } into the journal while it still
// holds the song's write lock: the ticket's line is the edit's place in commit order, and the
// row appended later under the same id takes that place. Rows without a ticket keep their own
// line. A ticket whose row is still missing holds every later row back while its owner process
// lives, so polling never sees a later edit before an earlier one, and numbers handed out stay
// fixed. The owner voids a ticket whose edit failed; a reader voids one whose owner is gone, then
// reads again, because the owner may have written its row just before it exited. Every record
// starts on a fresh line, so a line torn by a crashed writer cannot swallow the next one.
function orderedRows(text) {
  const lines = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      row = null;
    }
    if (row && typeof row === 'object') lines.push(row);
  }
  const tickets = new Set();
  const voided = new Map();
  lines.forEach((row, at) => {
    if (typeof row.ticket === 'string') tickets.add(row.ticket);
    else if (typeof row.void === 'string' && !voided.has(row.void)) voided.set(row.void, at);
  });
  const placed = new Map();
  lines.forEach((row, at) => {
    const id = row.id;
    if (typeof row.ticket === 'string' || typeof row.void === 'string' || !tickets.has(id) || placed.has(id)) return;
    if (!(voided.get(id) < at)) placed.set(id, row);
  });
  const slots = [];
  for (const row of lines) {
    if (typeof row.ticket === 'string') {
      if (placed.has(row.ticket)) slots.push({ row: placed.get(row.ticket) });
      else if (!voided.has(row.ticket)) slots.push({ id: row.ticket, pid: row.pid, at: row.at });
    } else if (typeof row.void !== 'string' && placed.get(row.id) !== row) slots.push({ row });
  }
  const rows = [];
  const dead = [];
  for (const slot of slots) {
    if (slot.row) {
      if (!dead.length) rows.push({ ...slot.row, seq: rows.length + 1 });
    } else if (stillWriting(slot)) break;
    else dead.push(slot.id);
  }
  return { lines, rows, dead };
}

// Whether the process that holds a ticket can still be writing its row. Its number alone does not say:
// after a restart another program may have it, so a ticket older than the longest write is dead too.
const stillWriting = ({ pid, at }) => alive(pid) && !(at && (at < Date.now() - uptime() * 1000 - 60000 || Date.now() - at > 40 * 60 * 1000));

const record = (items) => items.map((item) => '\n' + JSON.stringify(item)).join('') + '\n';

async function voidTickets(path, ids) {
  if (!ids.length) return true;
  try {
    await appendFile(path, record(ids.map((id) => ({ void: id }))), 'utf8');
    return true;
  } catch (error) {
    console.error('journal: could not void ' + ids.length + ' unfinished ticket(s): ' + error.code);
    return false;
  }
}

async function journalRows(path) {
  for (;;) {
    const ordered = orderedRows(await readFile(path, 'utf8'));
    if (!ordered.dead.length || !(await voidTickets(path, ordered.dead))) return ordered;
  }
}

// Note files a track plays from elsewhere in the song folder than midi/, as the engine's history follows them.
function namedOutsideMidi(dir, song) {
  const out = new Set();
  for (const track of Object.values(song?.tracks || {})) {
    const source = track?.source;
    if (typeof source !== 'string' || !source || (track.kind !== 'midi' && !/\.midi?$/i.test(source))) continue;
    const name = relative(resolve(dir), resolve(dir, source)).replaceAll('\\', '/');
    if (name && !name.startsWith('..') && !isAbsolute(name) && !name.startsWith('midi/')) out.add(name);
  }
  return [...out].sort();
}

// What Undo and redo work on, song.json and the MIDI files, with a fingerprint of the two.
export async function songState(dir) {
  try {
    const raw = await readFile(join(dir, 'song.json'));
    const hash = createHash('sha256').update('song.json\0').update(raw);
    const names = await readdir(join(dir, 'midi'), { recursive: true }).catch(() => []);
    const midi = {};
    for (const name of names.map((item) => item.replaceAll('\\', '/')).filter((item) => /\.midi?$/i.test(item)).sort()) {
      const bytes = await readFile(join(dir, 'midi', name));
      hash.update('\0midi/' + name + '\0').update(bytes);
      midi[name] = createHash('sha256').update(bytes).digest('hex');
    }
    const song = JSON.parse(raw);
    for (const name of namedOutsideMidi(dir, song)) {
      const bytes = await readFile(join(dir, name)).catch(() => null);
      if (!bytes) continue;
      hash.update('\0' + name + '\0').update(bytes);
      midi[name] = createHash('sha256').update(bytes).digest('hex');
    }
    return { revision: hash.digest('hex').slice(0, 16), song, midi };
  } catch {
    return null;
  }
}

const PART_NAMES = { gain_db: 'fader', fx: 'tools', chain: 'tools', engine: 'instrument', locked: 'lock', bpm: 'tempo', bars: 'length' };
const differing = (before = {}, after = {}) => [...new Set([...Object.keys(before), ...Object.keys(after)])]
  .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));

// What changed from one song state to the next, for an edit that left no journal row of its own.
export function describeChange(before, after) {
  const parts = [];
  const named = (keys) => [...new Set(keys.map((key) => PART_NAMES[key] || key))].join(', ');
  for (const [group, label] of [['tracks', ''], ['returns', 'return ']]) {
    const was = before.song[group] || {};
    const is = after.song[group] || {};
    for (const name of differing(was, is)) {
      if (!was[name]) parts.push('added ' + label + name);
      else if (!is[name]) parts.push('removed ' + label + name);
      else parts.push(label + name + ' ' + named(differing(was[name], is[name])));
    }
  }
  for (const key of differing(before.song, after.song)) {
    if (key === 'master') parts.push('master ' + named(differing(before.song.master, after.song.master)));
    else if (key !== 'tracks' && key !== 'returns') parts.push(PART_NAMES[key] || key);
  }
  for (const name of differing(before.midi, after.midi)) parts.push('notes of ' + basename(name).replace(/\.midi?$/i, ''));
  return parts.join('; ').slice(0, 200) || 'nothing audible';
}

// Entries that do not change the song, so no later Undo can be theirs.
const NOT_AN_EDIT = new Set(['undo', 'redo', 'take_back', 'snapshot', 'generate', 'export']);

async function songFolder(dataDir, songId) {
  try {
    return normalizeConfig(JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8'))).songs.find((song) => song.id === songId)?.dir;
  } catch {
    return undefined;
  }
}

const producer = (rows, revision) => rows.findLast((row) => row.state === revision && !NOT_AN_EDIT.has(row.kind));

// What a history step is called: the words of the journal row that made it, or else the engine's own.
export function stepText(rows, step) {
  const row = step && rows.findLast((item) => item.steps?.includes(step.n));
  if (!row) return step?.label ?? null;
  return (row.kind === 'undo' ? row.after?.undid : row.kind === 'redo' ? row.after?.redid : row.text) ?? step.label;
}

// What this writer's next Undo would remove.
export async function nextUndo(dataDir, songId, helper, args) {
  if (!dataDir) return null;
  let step;
  try {
    step = (await helper.request('history', { ...args, limit: 1 })).next_undo;
  } catch (error) {
    if (error.code === 'engine_unavailable') return null;
    throw error;
  }
  return stepText(await readJournal(dataDir, songId, 0, Infinity), step);
}

// Runs an undo or redo and says what it took back and what this writer's next Undo would remove.
export async function historyStep(dataDir, songId, dir, kind, run) {
  const was = await songState(dir);
  const result = await run();
  const now = await songState(dir);
  const moved = was && now ? { from: was.revision, to: now.revision, changed: kind === 'undo' ? describeChange(now, was) : describeChange(was, now), notes: differing(was.midi, now.midi).length > 0 } : {};
  const rows = await readJournal(dataDir, songId, 0, Infinity);
  const state = result.state ?? {};
  const taken = state.took_back?.length ? { n: state.took_back[0], label: state.label } : null;
  // A step with no journal row is described by what differs. An engine from before the step history names no
  // steps, and there the song's fingerprint is all there is.
  const name = (taken ? rows.some((row) => row.steps?.includes(taken.n)) && stepText(rows, taken) : producer(rows, kind === 'undo' ? moved.from : moved.to)?.text)
    || moved.changed || taken?.label || 'the last change';
  const next = 'next_undo' in state ? stepText(rows, state.next_undo)
    : state.can_undo === false ? null : producer(rows, moved.to)?.text ?? (state.can_undo ? 'a change that has no history entry' : null);
  return { result, moved, said: { [kind === 'undo' ? 'undid' : 'redid']: name, next_undo: next } };
}

// A ticket for one song edit, passed to the helper as `journal` and then to recordJournal.
export function journalTicket(dataDir, songId) {
  if (!dataDir || !songId) return undefined;
  return { path: journalFile(dataDir, songId), id: randomBytes(8).toString('hex'), pid: process.pid };
}

// Runs one ticketed edit and its journal row; if either fails the ticket is voided, so it never
// holds later rows back.
export async function journalEdit(ticket, edit) {
  try {
    return await edit();
  } catch (error) {
    if (ticket) await voidTickets(ticket.path, [ticket.id]);
    throw error;
  }
}

export async function appendJournal(dataDir, songId, entry, ticket) {
  if (!dataDir) throw new HttpError(500, 'no_data_dir', 'The studio data folder is unknown.');
  const dir = join(dataDir, 'journal');
  await mkdir(dir, { recursive: true });
  const path = journalFile(dataDir, songId);
  const seen = writing.getStore();
  const idle = Boolean(seen?.wrote && !seen.changed);
  const steps = seen?.steps;
  if (seen) {
    seen.wrote = seen.changed = false;
    seen.steps = undefined;
  }
  const previous = journalChains.get(path) ?? Promise.resolve();
  const run = previous.then(async () => {
    const id = ticket?.id ?? randomBytes(8).toString('hex');
    const dir = idle || NOT_AN_EDIT.has(entry.kind) ? undefined : await songFolder(dataDir, songId);
    const state = dir ? (await songState(dir))?.revision : undefined;
    // A write that changed nothing has no Undo step: it says so, and names no state that Undo could leave.
    const made = idle ? { unchanged: true, text: 'Nothing changed: ' + entry.text } : state ? { state } : {};
    const by = author.getStore();
    const named = entry.actor === 'agent' && by?.kind === 'agent' && by.name ? { agent: by.name } : {};
    const line = { at: new Date().toISOString(), ...entry, ...named, ...made, ...(steps?.length && !idle ? { steps } : {}), id };
    await appendFile(path, record([line]), 'utf8');
    const { lines, rows } = await journalRows(path);
    const row = rows.find((item) => item.id === id);
    if (row) return row;
    if (lines.some((item) => item.id === id && item.actor === line.actor)) return { ...line, seq: null };
    throw new HttpError(500, 'journal_unreadable', 'The change was saved, but its journal entry could not be read back.');
  });
  journalChains.set(path, run.catch(() => {}));
  return run;
}

export async function readJournal(dataDir, songId, since = 0, limit = 200) {
  if (!dataDir || !songId) return [];
  try {
    const { rows } = await journalRows(journalFile(dataDir, songId));
    return rows.filter((row) => row.seq > since).slice(-limit);
  } catch {
    return [];
  }
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Jobs live in jobs.mjs; these are the names other code has always taken from here.
export { cancelJob, jobProgress, listJobs, startJob, studioRenders } from './jobs.mjs';

export function describeEntry(kind, target, before, after) {
  const num = (value) => (typeof value === 'number' ? (Number.isInteger(value) ? String(value) : value.toFixed(2)) : String(value));
  const b = before || {};
  const a = after || {};
  switch (kind) {
    case 'track_update': {
      const parts = [];
      if (a.gain_db !== undefined) parts.push('gain ' + num(a.gain_db) + ' dB');
      if (a.pan !== undefined) parts.push('pan ' + num(a.pan));
      if (a.mute !== undefined) parts.push(a.mute ? 'muted' : 'unmuted');
      if (a.solo !== undefined) parts.push(a.solo ? 'solo on' : 'solo off');
      if (a.plugin_print !== undefined) parts.push(a.plugin_print === 2 ? 'plug-ins print the new way' : 'plug-ins print the old way');
      if (a.engine !== undefined) parts.push('instrument ' + ((a.engine && a.engine.name) || (a.engine && a.engine.type) || 'changed'));
      return 'Set ' + target + ' ' + parts.join(', ');
    }
    case 'midi_edit':
      return 'Wrote ' + num(a.notes) + (a.notes === 1 ? ' note' : ' notes') + ' to ' + target + (b.notes !== undefined ? ' (was ' + num(b.notes) + ')' : '');
    case 'abc_edit':
      return 'Wrote ABC to ' + target + ' (' + num(a.notes) + ' notes)';
    case 'track_add':
      return (a.recording ? 'Added recording track ' : 'Added MIDI track ') + target;
    case 'track_remove':
      return 'Removed track ' + target;
    case 'track_lock':
      return (a.locked ? 'Locked ' : 'Unlocked ') + target;
    case 'song_set':
      return 'Changed song settings: ' + Object.keys(a).join(', ');
    case 'snapshot':
      return 'Snapshot: ' + a.message;
    case 'generate':
      return 'Generated ' + target + ' with ' + a.engine;
    case 'track_engine':
      // The strings' own name already says what they are: "modelled strings, strumming".
      return 'Set ' + target + ' instrument to ' + (a.type === 'strings' && a.name ? a.name : a.type + ' ' + (a.name || ''));
    case 'track_fx':
      return (a.cleared ? 'Cleared effects on ' : 'Set effects on ') + target + (a.cleared ? '' : ': ' + a.stages.join(', '));
    case 'track_sends':
      return 'Set ' + target + ' sends: ' + a.buses.join(', ');
    case 'song_returns':
      return 'Changed return buses: ' + a.buses.join(', ');
    case 'track_automation': {
      const lanes = Object.keys((a && a.automation) || {});
      return (lanes.length ? 'Set ' + target + ' automation: ' + lanes.join(', ') : 'Cleared ' + target + ' automation');
    }
    case 'song_master':
      return 'Changed master settings: ' + Object.keys(a.master || {}).join(', ');
    case 'song_sections':
      return 'Set ' + (a.sections || []).length + ' sections';
    case 'song_loop':
      return 'Changed the loop region';
    case 'master_reference':
      return a.reference ? 'Set the master reference' : 'Cleared the master reference';
    case 'midi_ops':
      return 'Applied ' + a.op + ' to ' + target + ' (' + num(a.notes) + ' notes)';
    case 'undo':
      return ('Undid: ' + (a.undid || 'the last change')).slice(0, 400);
    case 'redo':
      return ('Redid: ' + (a.redid || 'the last change')).slice(0, 400);
    case 'take_back':
      return ('Took back: ' + (a.took || []).join('; ')).slice(0, 400);
    case 'snapshot_restore':
      return 'Restored snapshot ' + target + (a.commit ? ' (' + a.commit + ')' : '');
    case 'scope_restore':
      return 'Restored ' + (a.tracks || []).join(', ') + ' from snapshot ' + target;
    default:
      return kind + (target ? ' ' + target : '');
  }
}

export async function recordJournal(dataDir, songId, actor, kind, target, before, after, ticket, extra = {}) {
  return appendJournal(dataDir, songId, { actor, ...extra, kind, target, before: before ?? null, after: after ?? null, text: describeEntry(kind, target, before, after) }, ticket);
}
