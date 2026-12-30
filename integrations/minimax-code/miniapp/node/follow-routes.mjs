// The follow view's routes. Studio's page only reads here; what an agent says or asks arrives from
// its connector tools, so none of these is an action of its own.
import { HttpError } from './lib.mjs';
import { followInput, readState, statePicture } from './follow.mjs';
import { followAudio } from './follow-render.mjs';

export function followRoutes({ recorder, renders, learn, songById, json, readJson, sendAudio, client }) {
  if (recorder) void renders.live.warm();
  return async function followRoute({ method, path, url, request, response }) {
    if (method === 'GET' && path === '/api/follow') {
      const song = songById(url.searchParams.get('id') ?? '');
      if (!recorder) throw new HttpError(404, 'not_found', 'This runtime keeps no follow history.');
      renders.live.active(song);
      await learn.poll();
      json(response, await recorder.page(song, Math.max(0, Number(url.searchParams.get('since')) || 0)));
      return true;
    }
    if (method === 'GET' && path === '/api/follow/state') {
      const picture = await statePicture(songById(url.searchParams.get('id') ?? ''), url.searchParams.get('state') ?? '');
      if (!picture) throw new HttpError(404, 'not_found', 'Studio no longer keeps that state.');
      json(response, picture);
      return true;
    }
    if (method === 'GET' && path === '/api/follow/live') {
      const song = songById(url.searchParams.get('id') ?? '');
      const before = url.searchParams.get('before') ?? '';
      const after = url.searchParams.get('after') ?? '';
      if (!(await readState(song, before)) || !(await readState(song, after))) throw new HttpError(404, 'not_found', 'Studio no longer keeps that change.');
      const seconds = Number(url.searchParams.get('through') ?? 0);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86400) throw new HttpError(400, 'invalid_value', 'Invalid playback window.');
      const pair = await renders.live.pair(song, before, after, seconds, response);
      if (!response.destroyed) json(response, pair);
      return true;
    }
    if (method === 'GET' && path === '/api/follow/stem') {
      const song = songById(url.searchParams.get('id') ?? '');
      const file = await renders.live.stem(song, url.searchParams.get('file'));
      await sendAudio(request, response, method, file, file.endsWith('.wav') ? 'audio/wav' : 'application/octet-stream');
      return true;
    }
    if (method === 'GET' && (path === '/api/follow/render' || path === '/api/follow/audio')) {
      const song = songById(url.searchParams.get('id') ?? '');
      const state = url.searchParams.get('state') ?? '';
      if (!(await readState(song, state))) throw new HttpError(404, 'not_found', 'Studio no longer keeps that version.');
      if (path === '/api/follow/render') json(response, await renders.status(song, state));
      else await sendAudio(request, response, request.method, followAudio(song, state), 'audio/wav');
      return true;
    }
    if (method === 'POST' && (path === '/api/follow/say' || path === '/api/follow/ask')) {
      if (client() !== 'agent') throw new HttpError(403, 'follow_agent_only', 'Only a connected agent writes here.');
      const body = await readJson(request);
      const song = songById(body.id);
      let input;
      try {
        input = followInput(path, body);
      } catch (error) {
        throw new HttpError(error.status || 400, error.code || 'invalid_value', error.message);
      }
      if (!recorder) json(response, { shown: false });
      else if (path === '/api/follow/say') json(response, { shown: Boolean(recorder.say(song, input)) });
      else json(response, { shown: input.answered !== undefined ? recorder.answer(song, input.answered) : Boolean(recorder.ask(song, input)) });
      return true;
    }
    return false;
  };
}
