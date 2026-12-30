// The two calls that tell the person watching Studio's follow view what comes next, and ask them something.
// Neither reads or changes a song. With no Studio open to show it, nothing is shown.
import { learnLink, reportsSent } from './learn-mcp.mjs';
import { followInput } from './follow.mjs';
import { HttpError } from './lib.mjs';

const BARS = { type: ['integer', 'array'], items: { type: 'integer' }, description: 'A bar number or [first, last], counted from 1 as Studio shows them, last included.' };

export const FOLLOW_TOOLS = [
  {
    name: 'studio_say',
    description: 'Tell the person watching Studio what you are about to do, in one plain sentence, before a change or a longer step. Say where (tracks, bars) and why. They only watch and may not mix music, so use everyday words: doing becomes the title of the change. It changes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        doing: { type: 'string', maxLength: 200, description: 'What you are about to do, such as "Making room for the kick in the bass".' },
        why: { type: 'string', maxLength: 280 },
        tracks: { type: 'array', maxItems: 16, items: { type: 'string' }, description: 'Track names, track:x, return:x or master.' },
        bars: BARS,
      },
      required: ['songId', 'doing'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_ask',
    description: 'Show a question and its answers in Studio. It only shows it: still ask the person in chat and wait there. Call it again with answered when they reply. Studio also drops the question when you next change the song.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        question: { type: 'string', maxLength: 200 },
        choices: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'string', maxLength: 60 } },
        answered: { type: 'string', maxLength: 120, description: 'What the person answered. Send it instead of question and choices.' },
      },
      required: ['songId'],
      additionalProperties: false,
    },
  },
];

export async function followCall(dataDir, name, args) {
  const path = name === 'studio_say' ? '/api/follow/say' : '/api/follow/ask';
  const body = args && typeof args === 'object' ? args : {};
  if (typeof body.songId !== 'string' || !body.songId.trim()) throw new HttpError(400, 'invalid_value', 'songId is required.');
  let input;
  try {
    input = followInput(path, body);
  } catch (error) {
    throw new HttpError(400, 'invalid_value', error.message);
  }
  return { shown: await post(dataDir, path, { ...input, id: body.songId.trim() }) };
}

export async function post(dataDir, path, body) {
  try {
    // The change before this one reaches Studio first, so it does not read as made after these words.
    await reportsSent();
    const link = await learnLink(dataDir);
    if (!link) return false;
    const response = await fetch(link.base + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + link.token },
      body: JSON.stringify(body),
    });
    return response.ok && Boolean((await response.json()).shown);
  } catch {
    return false;
  }
}
