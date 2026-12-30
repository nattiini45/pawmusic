// Scoped snapshots and side-by-side comparison. None of these routes touch the
// open song except restore, which is one undoable edit of the chosen tracks.
import { HttpError, NAME_RULE, NOTHING_TO_UNDO, isName } from './lib.mjs';

const CONTEXTS = ['solo', 'mix'];
const MAX_TRACKS = 64;

function trackList(value, required, writes = false) {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, 'invalid_value', 'Choose at least one track.');
    return undefined;
  }
  if (!Array.isArray(value) || (required && !value.length) || value.length > MAX_TRACKS) {
    throw new HttpError(400, 'invalid_value', 'Choose between 1 and ' + MAX_TRACKS + ' tracks.');
  }
  for (const id of value) {
    if (!isName(id)) throw new HttpError(400, 'invalid_name', 'Invalid track name. ' + NAME_RULE + (writes ? ' ' + NOTHING_TO_UNDO : ''));
  }
  if (new Set(value).size !== value.length) throw new HttpError(400, 'invalid_value', 'A track is listed twice.');
  return value;
}

function label(value, max, what, required) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new HttpError(400, 'invalid_value', what + ' is required.');
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new HttpError(400, 'invalid_value', what + ' must be up to ' + max + ' characters on one line.');
  }
  return value.trim() || undefined;
}

export async function versionRoutes({ method, path, url, request, response, helper, config, songById, readJson, json, invalidate, journal, safeText, checked }) {
  const base = (song) => ({ engine: config.engine, song: song.dir });
  if (method === 'GET' && path === '/api/versions/list') {
    const song = songById(url.searchParams.get('id') ?? '');
    json(response, await helper.request('version_list', base(song)));
    return true;
  }
  if (method !== 'POST') return false;
  if (method === 'POST' && path === '/api/versions/snapshot') {
    const body = await readJson(request);
    const song = songById(body.id);
    const tracks = trackList(body.tracks, true, true);
    const message = label(body.message, 200, 'A snapshot message', true);
    const name = label(body.name, 60, 'A snapshot name', false);
    const result = await helper.request('version_snapshot_tracks', { ...base(song), tracks, message, name });
    invalidate();
    const entry = await journal(song, 'snapshot', '', null, { message: result.line_name + ' r' + result.revision + ' · ' + message, commit: result.commit, tracks });
    json(response, { ...result, journal: entry });
    return true;
  }
  if (method === 'POST' && path === '/api/versions/prepare') {
    const body = await readJson(request);
    const song = songById(body.id);
    const ref = body.ref === 'current' ? 'current' : safeText(body.ref, 'snapshot reference');
    const context = body.context ?? 'solo';
    if (!CONTEXTS.includes(context)) throw new HttpError(400, 'invalid_value', 'Choose solo or mix.');
    if (body.bpm !== undefined && (typeof body.bpm !== 'number' || !Number.isFinite(body.bpm) || body.bpm < 1 || body.bpm > 999)) {
      throw new HttpError(400, 'invalid_value', 'bpm must be a number from 1 to 999.');
    }
    json(response, await helper.request('version_prepare_pane', { ...base(song), ref, tracks: trackList(body.tracks, false), context, bpm: body.bpm }));
    return true;
  }
  if (method === 'POST' && path === '/api/versions/restore') {
    const body = await readJson(request);
    const song = songById(body.id);
    const ref = safeText(body.ref, 'snapshot reference');
    const tracks = trackList(body.tracks, true, true);
    const result = await helper.request('version_restore_scope', { ...base(song), ref, tracks, ...checked(body) });
    invalidate();
    const entry = await journal(song, 'scope_restore', ref, null, { tracks: result.restored.map((item) => item.track), commit: result.commit });
    json(response, { ...result, journal: entry, revision: result.revision_now });
    return true;
  }
  return false;
}
