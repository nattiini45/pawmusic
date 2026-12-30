// Codex requires a live acknowledgement before song work. Other clients can report opportunistically.
import { requireStudio, studioChange, unavailable } from './cocreation.mjs';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { discoveryProof } from './control.mjs';
import { keepState } from './follow.mjs';
import { normalizeConfig } from './lib.mjs';
import { cleanIntent, intentApplies, toolInfo } from '../client/learn-steps.mjs';

const WHY = { type: 'string', maxLength: 280, description: 'Optional. One short sentence on why you are making this call. Studio shows it to the person in Learn Mode as your stated intent. It never changes what the call does.' };
const TITLE = { type: 'string', maxLength: 80, description: 'Optional. A short title for this change in everyday words, for someone watching who does not mix music, such as "Making room for the kick in the bass". No mixing terms. Studio shows it quoted as your words, above what the change measurably did.' };
const REPORT_MS = 800;

const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function applies(name, tools) {
  if (!intentApplies(name)) return false;
  const schema = tools.find((tool) => tool.name === name)?.inputSchema;
  return Boolean(schema) && schema.type === 'object' && !Object.prototype.hasOwnProperty.call(schema.properties || {}, 'why');
}

const titled = (name, tools) => applies(name, tools) && !Object.prototype.hasOwnProperty.call(tools.find((tool) => tool.name === name).inputSchema.properties || {}, 'title');

export function withIntent(tools) {
  return tools.map((tool) => (applies(tool.name, tools) ? { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...(tool.inputSchema.properties || {}), why: WHY, ...(titled(tool.name, tools) ? { title: TITLE } : {}) } } } : tool));
}

// The tool keeps the very arguments object the client sent (other modules key per-call state on it), so
// why and title are read here and left in place: no tool reads them, and Learn's own report leaves them out.
export function splitIntent(name, args, tools) {
  if (!applies(name, tools) || !plainObject(args)) return { args, intent: '', title: '' };
  return { args, intent: cleanIntent(args.why), title: titled(name, tools) ? cleanIntent(args.title, 80) : '' };
}

function shallow(value, depth = 0) {
  if (!plainObject(value)) return {};
  const out = {};
  for (const [key, item] of Object.entries(value).filter(([key]) => depth > 0 || (key !== 'why' && key !== 'title')).slice(0, 40)) {
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) out[key] = item;
    else if (typeof item === 'string') out[key] = item.slice(0, 120);
    else if (Array.isArray(item)) out[key] = { items: item.length };
    else if (plainObject(item)) out[key] = depth === 0 && key === 'args' ? shallow(item, 1) : { fields: Object.keys(item).length };
  }
  return out;
}

let cached = null;

export async function learnLink(dataDir) {
  if (!dataDir) return null;
  // Studio writes follow/on while it records for the follow view, and learn/on while Learn Mode is on.
  const [following, learning] = await Promise.all([join(dataDir, 'follow', 'on'), join(dataDir, 'learn', 'on')].map((flag) => stat(flag).then(() => true, () => false)));
  if (!following && !learning) {
    cached = null;
    return null;
  }
  const file = join(dataDir, 'session.json');
  const { mtimeMs } = await stat(file);
  const as = (link) => (link ? { ...link, learning } : null);
  if (cached && cached.file === file && cached.mtimeMs === mtimeMs && Date.now() - cached.at < 10000) return as(cached.link);
  const { port, session, token } = JSON.parse(await readFile(file, 'utf8'));
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(token)) return null;
  const base = 'http://127.0.0.1:' + port;
  const check = await fetch(base + '/api/session', { headers: { authorization: 'Discovery ' + discoveryProof(token) }, redirect: 'error', signal: AbortSignal.timeout(REPORT_MS) });
  const link = check.ok && (await check.json()).session === session ? { base, token } : null;
  cached = { file, mtimeMs, at: Date.now(), link };
  return as(link);
}

function jobOf(result) {
  if (!plainObject(result)) return undefined;
  if (plainObject(result.job) && typeof result.job.id === 'string') return result.job.id;
  if (typeof result.id === 'string' && typeof result.kind === 'string' && typeof result.status === 'string') return result.id;
  return undefined;
}

// The song as it is before a change, kept by the connector itself for the follow view.
async function keptBefore(dataDir, args) {
  try {
    const id = args.songId ?? args.args?.id;
    if (typeof id !== 'string') return null;
    const { songs } = normalizeConfig(JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')));
    const song = songs.find((item) => item.id === id);
    return song ? (await keepState(song)).id : null;
  } catch {
    return null;
  }
}

// Reports leave in order. Codex edits and Learn Mode wait for acknowledgement.
let sending = Promise.resolve();
export const reportsSent = () => sending;

export async function traceTool({ dataDir, name, args, tools, coCreate = false }, run) {
  const split = splitIntent(name, args, tools);
  const change = coCreate && studioChange(name, split.args || {});
  if (change && !split.title) split.title = change.title;
  const txn = randomUUID();
  const titleOf = split.title ? { title: split.title } : {};
  const meta = { intent: split.intent, ...titleOf, trace: txn, surface: 'mcp' };
  let link = null;
  try {
    link = await learnLink(dataDir);
  } catch {
    link = null;
  }
  const report = (body) => {
    if (!link) return undefined;
    const { base, token } = link;
    sending = sending.then(async () => {
      try {
        const response = await fetch(base + '/api/learn/trace', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(change ? 8000 : REPORT_MS),
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
          body: JSON.stringify(body),
        });
        return response.ok;
      } catch { return false; }
    });
    return sending;
  };
  // A call that can change the song starts once it has been read: here, or else by Studio.
  const info = toolInfo(name);
  const reads = info?.readOnly(split.args || {}) === true;
  // It also starts only once Studio has the reports of the calls before it: Studio reads the song when a call
  // ends, and must not find this change in it. Between calls made one after another this has already happened.
  if (!reads) await sending;
  if (change) {
    await requireStudio(link, change, split.title, split.intent);
    meta.liveStudio = link;
  }
  const before = link && !link.learning && !reads && !info?.nested ? await keptBefore(dataDir, split.args || {}) : null;
  const started = report({ phase: 'started', txn, tool: name, args: shallow(split.args), intent: split.intent, ...titleOf, ...(before ? { before, at: Date.now() } : {}) });
  if (change || link?.learning || (!reads && !before)) {
    const accepted = await started;
    if (change && !accepted) throw unavailable('Studio did not acknowledge the start of this step.');
  }
  let ok = false;
  let error = null;
  let jobId;
  let result;
  let acknowledged;
  try {
    result = await run(split.args, meta);
    ok = true;
    jobId = jobOf(result);
  } catch (failure) {
    error = { code: typeof failure?.code === 'string' ? failure.code : '', message: String(failure?.message || '').slice(0, 300) };
    throw failure;
  } finally {
    const finished = report({ phase: 'finished', txn, tool: name, ok, error, jobId });
    // A job's lines are matched to this call, so Studio hears of it before the job can show up there.
    // A lost completion must never cause an already applied edit to be retried.
    if (change || link?.learning || jobId) acknowledged = await finished;
  }
  if (change && !acknowledged) {
    const followWarning = 'The call succeeded but Studio did not confirm the final Follow update. Do not repeat the change. Check the journal and reconnect Studio.';
    return { ...(plainObject(result) ? result : { result }), followWarning };
  }
  return result;
}

export function learnHeaders(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const headers = {};
  const intent = cleanIntent(meta.intent);
  if (intent) headers['x-pawmusic-intent'] = encodeURIComponent(intent);
  const title = cleanIntent(meta.title, 80);
  if (title) headers['x-pawmusic-title'] = encodeURIComponent(title);
  if (typeof meta.trace === 'string' && /^[0-9a-f-]{36}$/.test(meta.trace)) headers['x-pawmusic-trace'] = meta.trace;
  if (meta.surface === 'mcp' || meta.surface === 'cli') headers['x-pawmusic-surface'] = meta.surface;
  return headers;
}

export function cliMeta(argv) {
  const index = argv.indexOf('--why');
  const inline = argv.find((item) => typeof item === 'string' && item.startsWith('--why='));
  const why = inline ? inline.slice(6) : index >= 0 ? argv[index + 1] : '';
  return { intent: cleanIntent(why || ''), surface: 'cli' };
}
