// Checking a track's notes against a recording. Only apply changes a song, as one Undo step.
import { createReadStream } from 'node:fs';

import { HttpError, journalEdit, journalTicket } from './lib.mjs';

export async function noteCheckRoutes({ method, path, url, request, response, helper, config, dataDir, songById, readJson, json, invalidate, journal, safeText }) {
  const engine = config.engine;
  const call = (body) => ({ engine, song: songById(body.id).dir, track: safeText(body.track, 'track name') });
  if (method === 'GET' && path === '/api/midi/check') {
    json(response, await helper.request('note_check_status', { engine }));
    return true;
  }
  if (method === 'POST' && path === '/api/midi/check/download') {
    const body = await readJson(request);
    json(response, await helper.request('note_check_download', { engine, confirm_bytes: Number(body.confirm_bytes) }));
    return true;
  }
  if (method === 'POST' && path === '/api/midi/check') {
    const body = await readJson(request);
    json(response, await helper.request('note_check', { ...call(body), recording: String(body.recording ?? ''), instrument: String(body.instrument ?? ''), offset_s: body.offset_s }));
    return true;
  }
  if (method === 'POST' && path === '/api/midi/check/listen') {
    const body = await readJson(request);
    json(response, await helper.request('note_check_listen', { ...call(body), check: String(body.check ?? ''), proposal: String(body.proposal ?? '') }));
    return true;
  }
  if (method === 'GET' && path === '/api/midi/check/audio') {
    const query = { id: url.searchParams.get('id') ?? '', track: url.searchParams.get('track') };
    const found = await helper.request('note_check_audio', { ...call(query), file: url.searchParams.get('file') ?? '' });
    response.writeHead(200, { 'content-type': found.content_type, 'content-length': found.bytes, 'cache-control': 'private, no-cache' });
    createReadStream(found.path).pipe(response);
    return true;
  }
  if (method === 'POST' && path === '/api/midi/check/apply') {
    const body = await readJson(request);
    const song = songById(body.id);
    const track = safeText(body.track, 'track name');
    if (!Array.isArray(body.accept) || !body.accept.length) throw new HttpError(400, 'invalid_value', 'accept is a list of proposal ids from the check.');
    const ticket = journalTicket(dataDir, song.id);
    const { result, entry } = await journalEdit(ticket, async () => {
      const result = await helper.request('note_check_apply', { engine, song: song.dir, track, check: String(body.check ?? ''), accept: body.accept, journal: ticket });
      invalidate();
      if (!result.written) return { result, entry: null };
      const why = body.why ? { why: String(body.why).slice(0, 300) } : {};
      return { result, entry: await journal(song, 'midi_edit', track, { notes: result.before_notes }, { notes: result.inspect.note_count, source: result.source, checked: body.accept.length, ...(result.merged ? { combined: true } : {}), ...why }, undefined, ticket) };
    });
    json(response, { track: result.track, source: result.source, inspect: result.inspect, validate: result.validate, journal: entry, file_sha: result.file_sha, merged: result.merged, written: result.written, revision: result.revision_now });
    return true;
  }
  return false;
}
