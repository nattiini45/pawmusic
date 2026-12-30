// The plug-in kit over MCP: typed tools and a contract resource so a cold agent can build a new
// named native gain effect, ask the operator to approve it, route it into a song and roll it back.
// Approval is not reachable from here; the operator runs plugin_kit.py approve in a terminal.
import { join } from 'node:path';
import { Helper, HttpError } from './lib.mjs';

export const KIT_CONTRACT_URI = 'pawmusic://plugin-kit/contract';

export const KIT_INSTRUCTIONS = [
  'Read songs with studio_status and studio_song before editing.',
  'To create a NEW native audio effect, read the resource ' + KIT_CONTRACT_URI + ' (or call plugin_kit_contract) first.',
  'The kit builds one kind of plug-in today: a named stereo linear gain effect (VST3) from the vetted gain-v1 template, described declaratively by id, name and one parameter.',
  'Flow: plugin_build -> plugin_request_staging -> the operator approves in a terminal (you cannot approve) -> plugin_status -> plugin_route -> studio_render -> studio_jobs -> plugin_rollback by receipt only if the user asks -> plugin_unstage.',
  'A render is checked, not assumed: studio_render returns a job id; poll studio_jobs for that id until it is no longer running. "done" alone is not success. Success is status done with verdict.ok true. If the job failed, or verdict shows partial, silent or track_errors, tell the user exactly that and do not report the render as working. Never roll back or undo on your own because of it.',
  'Approval gates staging into a song, routing, chain edits and renders. The plugin_build probe already loads the new binary in an isolated child process to validate it.',
  'Undo a kit edit with plugin_rollback and its receipt, not studio_undo: studio_undo reverts whatever changed last.',
].join(' ');

const spec = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'name', 'parameter'],
  properties: {
    id: { type: 'string', pattern: '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$', minLength: 3, maxLength: 32, description: 'Stable identity; keep it for later builds of the same plug-in.' },
    name: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9]*(?: [A-Za-z0-9]+)*$', minLength: 2, maxLength: 32, description: 'Display name the host shows.' },
    parameter: { type: 'object', additionalProperties: false, required: ['symbol'], properties: {
      symbol: { type: 'string', pattern: '^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$', maxLength: 24 },
      min: { type: 'number', minimum: 0, maximum: 4 },
      max: { type: 'number', minimum: 0, maximum: 4 },
      default: { type: 'number', minimum: 0, maximum: 4 },
    } },
  },
};
const songId = { type: 'string', description: 'A configured song id from studio_status.' };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export const KIT_TOOLS = [
  {
    name: 'plugin_kit_contract',
    title: 'Plug-in kit contract',
    description: 'Read the plug-in kit contract: what it can build (a new named native stereo gain effect from the vetted gain-v1 template), the spec schema, whether this host\'s toolchain is ready, the step order, the gates and every error code. Same content as the resource ' + KIT_CONTRACT_URI + '.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: readOnly,
  },
  {
    name: 'plugin_build',
    title: 'Build a new gain plug-in',
    description: 'Generate, compile and probe a NEW named native gain effect from a declarative spec in an isolated build folder. No source code, paths or compiler flags are accepted. Returns the build id, SHA-256 and the probe checks; status "validated" is required before staging.',
    inputSchema: { type: 'object', properties: { spec }, required: ['spec'], additionalProperties: false },
    annotations: writes,
  },
  {
    name: 'plugin_request_staging',
    title: 'Ask the operator to stage a build',
    description: 'Ask to stage one validated build for one song. Returns a pending request id and the terminal command the operator runs to approve it, using the Python interpreter Studio runs for the engine (Python 3.11 or newer; studio_action get.config returns it as python). plugin_build already loaded the binary once, in an isolated probe process. Until the operator approves that SHA-256 for that song, it is not staged into the song and cannot be routed, kept in an effect chain or rendered.',
    inputSchema: { type: 'object', properties: { songId, build: { type: 'string', pattern: '^b-[0-9a-f]{12}$' } }, required: ['songId', 'build'], additionalProperties: false },
    annotations: writes,
  },
  {
    name: 'plugin_status',
    title: 'Plug-in kit status',
    description: 'List kit builds, staging requests (pending_operator, approved or denied) and active approvals, optionally for one song.',
    inputSchema: { type: 'object', properties: { songId }, additionalProperties: false },
    annotations: readOnly,
  },
  {
    name: 'plugin_route',
    title: 'Insert an approved plug-in on a track',
    description: 'Append an operator-approved kit plug-in to the end of a track\'s effect chain with its parameter value. Returns an edit receipt for plugin_rollback. Refused with not_approved when the operator has not approved it for this song.',
    inputSchema: { type: 'object', properties: {
      songId,
      track: { type: 'string' },
      plugin: { type: 'string', description: 'The spec id.' },
      build: { type: 'string', pattern: '^b-[0-9a-f]{12}$', description: 'Optional; defaults to the latest approved build.' },
      params: { type: 'object', description: 'The single parameter symbol and its value, for example {"gain": 0.5}.', additionalProperties: { type: 'number' } },
    }, required: ['songId', 'track', 'plugin'], additionalProperties: false },
    annotations: writes,
  },
  {
    name: 'plugin_rollback',
    title: 'Roll back one kit edit',
    description: 'Restore the track\'s effect chain from before one plugin_route, by receipt. Touches nothing else in the song. Refused with stale_receipt when the chain changed since that edit.',
    inputSchema: { type: 'object', properties: { songId, receipt: { type: 'string', pattern: '^rc-[0-9a-f]{16}$' } }, required: ['songId', 'receipt'], additionalProperties: false },
    annotations: writes,
  },
  {
    name: 'plugin_unstage',
    title: 'Remove a staged plug-in',
    description: 'Revoke the song\'s approval for a kit plug-in and delete its staged binary. Refused with in_use while any track still uses it.',
    inputSchema: { type: 'object', properties: { songId, plugin: { type: 'string' } }, required: ['songId', 'plugin'], additionalProperties: false },
    annotations: { ...writes, destructiveHint: true },
  },
];

export const KIT_RESOURCES = [{
  uri: KIT_CONTRACT_URI,
  name: 'plugin-kit-contract',
  title: 'pawmusic plug-in kit contract',
  description: 'How to build, validate, get approved, route and roll back a new native gain effect.',
  mimeType: 'application/json',
}];

let building = null;

export function kitDir(dataDir) {
  return dataDir ? join(dataDir, 'plugin-kit') : null;
}

export async function readKitResource(uri, { helper, config }) {
  if (uri !== KIT_CONTRACT_URI) throw new HttpError(404, 'unknown_resource', 'Unknown resource. Known: ' + KIT_CONTRACT_URI);
  const data = await helper.request('kit_contract', { engine: config.engine || '' });
  return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
}

export async function callKit(name, a, { helper, config, dataDir, session, songById, needString, recordJournal }) {
  const kit = kitDir(dataDir);
  if (name === 'plugin_kit_contract') return helper.request('kit_contract', { engine: config.engine || '' });
  if (!kit) throw new HttpError(503, 'no_data_dir', 'The studio data folder is unknown, so the plug-in kit is unavailable.');
  switch (name) {
    case 'plugin_build': {
      // A build holds a helper for seconds to minutes. Use a dedicated one so reads never queue behind it.
      if (building) throw new HttpError(409, 'build_busy', 'Another plug-in build is running; retry when it finishes.');
      building = new Helper(helper);
      try {
        return await building.requestDirect('kit_build', { engine: config.engine, kit, spec: a.spec, session }, 600000);
      } finally {
        building.dispose();
        building = null;
      }
    }
    case 'plugin_request_staging': {
      const song = songById(needString(a, 'songId'));
      return helper.request('kit_request', { engine: config.engine, kit, song: song.dir, song_id: song.id, build: a.build, session });
    }
    case 'plugin_status':
      return helper.request('kit_status', { engine: config.engine, kit, song_id: typeof a.songId === 'string' ? a.songId : undefined });
    case 'plugin_route': {
      const song = songById(needString(a, 'songId'));
      const track = needString(a, 'track');
      const result = await helper.request('kit_route', { engine: config.engine, kit, song: song.dir, song_id: song.id, track, plugin: a.plugin, build: a.build, params: a.params, session });
      const journal = dataDir ? await recordJournal(dataDir, song.id, 'agent', 'plugin_route', track, result.before, { plugin: a.plugin, receipt: result.receipt }) : null;
      return { receipt: result.receipt, session: result.session, track: result.track, stage_index: result.stage_index, journal };
    }
    case 'plugin_rollback': {
      const song = songById(needString(a, 'songId'));
      const result = await helper.request('kit_rollback', { engine: config.engine, kit, song: song.dir, song_id: song.id, receipt: a.receipt, session });
      const journal = dataDir ? await recordJournal(dataDir, song.id, 'agent', 'plugin_rollback', result.track_id, result.before, { reverted: result.reverted, receipt: result.receipt }) : null;
      return { receipt: result.receipt, reverted: result.reverted, session: result.session, track_id: result.track_id, track: result.track, journal };
    }
    case 'plugin_unstage': {
      const song = songById(needString(a, 'songId'));
      return helper.request('kit_unstage', { engine: config.engine, kit, song: song.dir, song_id: song.id, plugin: a.plugin });
    }
    default:
      throw new HttpError(404, 'unknown_tool', 'Unknown tool.');
  }
}
