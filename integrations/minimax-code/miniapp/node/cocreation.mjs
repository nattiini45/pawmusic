// The Codex connector works alongside a musician in a running Studio. Reads can
// still discover songs and the transport can bring the right song into view.
import { actions } from '../client/actions.mjs';
import { ACTIONS, cleanIntent, toolInfo } from '../client/learn-steps.mjs';
import { HttpError } from './lib.mjs';

export const CO_CREATE = 'Co-create in the open pawmusic Studio. Use only Studio MCP for song work, including bulk MIDI, instruments, effects, project creation and renders. Never use shell scripts, direct file writes, CLI or offline builds to bypass Studio. Use get.songs, studio_open and studio_action get.context to verify the intended song. Send each edit through studio_action with args.id and a short top-level title for Follow. Use studio_say for longer listening steps. If blocked, restore the live session or explain the gap. Verify the loaded tag and playback with transport status.';

const posts = new Set(actions.filter((a) => a.method === 'POST' && a.fields.includes('id')).map((a) => a.name));
const previews = new Set(['tools.try', 'tools.masters']);
// Engine operations that only read, and those that rent or run a worker: none of them changes a song.
const reads = new Set(['studio.plan', 'studio.check', 'samples.list', 'perform.list', 'ingest.devices', 'midi.inspect', 'midi.validate', 'project.status', 'project.log', 'project.branches', 'project.verify-locks', 'takes.list']);
const songless = new Set(['remote.status', 'remote.models', 'remote.start', 'remote.load', 'remote.unload', 'remote.stop', 'remote.push-notebook']);

export function studioChange(name, args = {}) {
  const info = toolInfo(name);
  const nested = name === 'studio_action';
  // Match the connector's needString normalization before deciding whether a call writes.
  const action = nested && typeof args.action === 'string' ? args.action.trim() : info?.action;
  const body = nested ? args.args || {} : args;
  const id = nested ? body.id : body.songId;
  if (nested) {
    // A new project has no song feed yet. It still needs a connected dashboard.
    if (action === 'recover' || (action === 'command' && ['project.init', 'recover'].includes(body.operation) && !id)) return { dashboardOnly: true };
    if (action === 'command' && (reads.has(body.operation) || (!id && songless.has(body.operation)) || (body.operation === 'project.memory' && !body.fields?.append))) return null;
    if (!posts.has(action) || action === 'transport' || action === 'compare') return null;
    if (ACTIONS[action]?.readOnly(body) && !previews.has(action) && !body.prepare) return null;
    if (action === 'batch.run' && !id) return { dashboardOnly: true };
  } else {
    if (!info || info.readOnly(body) || (name === 'studio_master_candidates' && body.read === true)) return null;
    if (info.unknown && (!body.songId || name === 'plugin_status')) return null;
  }
  if (typeof id !== 'string' || !id.trim()) throw new HttpError(400, 'song_required', 'Use the configured song id from get.songs. Never pass a song folder instead.');
  const track = cleanIntent(body.track, 60);
  const family = ACTIONS[action]?.family;
  const doing = ({
    notes: 'Editing notes', render: 'Preparing audio', automation: 'Shaping changes over time',
    fx: 'Adjusting effects', mix: 'Adjusting the mix', master: 'Working on the master',
    generate: 'Creating a part', history: 'Updating song history', compare: 'Preparing a comparison',
    clips: 'Editing audio clips', track: 'Updating a track',
  })[family] || 'Updating the song';
  return { id, track, title: cleanIntent(doing + (track ? ' · ' + track : ''), 80), bars: action === 'render' ? body.bars : undefined };
}

export function unavailable(reason) {
  return new HttpError(409, 'studio_required', reason + ' Nothing was run. Use studio_open and check get.context in the same Studio before retrying. Do not bypass Studio.');
}

export async function requireStudio(link, change, title, why) {
  if (!link) throw unavailable('The Studio session is unavailable.');
  const request = async (path, body) => {
    try {
      const response = await fetch(link.base + path, {
        redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { authorization: 'Bearer ' + link.token, 'content-type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      if (response.ok) return await response.json();
    } catch { /* A missing acknowledgement cannot authorize an edit. */ }
    throw unavailable('Studio could not confirm ' + (body ? 'the Follow update.' : 'the open song.'));
  };
  const { id, track, bars } = change;
  const view = await request('/api/context' + (id ? '?id=' + encodeURIComponent(id) : ''));
  if (!view?.connected) throw unavailable('Open the dashboard in a browser or Studio window.');
  if (view.tab?.visible !== true || view.ambiguity?.some((key) => ['another-studio-tab', 'no-visible-studio-tab', 'different-song-open'].includes(key)) ||
      (id && (view.song?.id !== id || view.tab?.songId !== id))) {
    throw unavailable('Select the intended song in one visible Studio tab.');
  }
  if (view.pending?.saveFailed || view.pending?.unsavedNotes || view.pending?.loading) {
    throw unavailable('Wait for Studio to finish loading and saving the musician’s edits.');
  }
  if (change.dashboardOnly) return;
  const shown = await request('/api/follow/say', { id, doing: title, why, tracks: track ? [track] : [], bars });
  if (!shown?.shown) throw unavailable('Studio did not accept the Follow update.');
}
