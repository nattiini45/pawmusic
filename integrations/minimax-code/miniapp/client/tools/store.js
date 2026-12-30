// The one place the tool interface reads and writes. The song in the page is what is drawn; the tool
// table and each channel's version come from GET /api/tools, and every change goes through
// POST /api/tools/edit, one call per Undo step, so a person and the agent share one write path.
import { state, enc, syncMix, setStatus } from '/state.js';
import { getJson, postJson } from '/api.js';
import { hooks } from '/hooks.js';
import { live } from '/live.js';
import { draft } from '/heard.js';
import * as edits from '/edits.js';
import { namedEffect } from '/shelf-data.js';

export const table = { defs: new Map(), standard: [], notBuilt: [], ready: false };
const versions = { songId: '', bases: {}, song: '' };
let loading = null;
let failure = '';
let failedSong = null;
const redraws = new Set();

export const onRedraw = (fn) => { redraws.add(fn); return () => redraws.delete(fn); };
export function redraw() { for (const fn of redraws) fn(); }

export const tableError = () => failure;

function take(data) {
  table.defs = new Map(data.tools.map((def) => [def.kind, def]));
  table.standard = data.standard || [];
  table.notBuilt = data.not_built_yet || [];
  table.ready = true;
  versions.songId = state.songId;
  versions.song = data.base || '';
  versions.bases = Object.fromEntries(Object.entries(data.channels || {}).map(([target, channel]) => [target, channel.base]));
}

export function loadTable(force, wait = true) {
  if (!state.songId) return Promise.resolve(false);
  if (loading && !force) return loading;
  if (!force && failure && failedSong === state.songId) return Promise.resolve(false);
  if (!force && table.ready && versions.songId === state.songId) return Promise.resolve(true);
  const songId = state.songId;
  loading = (wait ? Promise.resolve(state.reading) : Promise.resolve())
    .then(() => getJson('/api/tools?id=' + enc(songId)))
    .then((data) => {
      if (state.songId !== songId) return false;
      failure = '';
      take(data);
      redraw();
      return true;
    })
    .catch((error) => {
      failure = error.message;
      failedSong = songId;
      redraw();
      return false;
    })
    .finally(() => { loading = null; });
  return loading;
}

export const def = (kind) => table.defs.get(kind) || null;
export const stageDef = (stage) => (stage && String(stage.fx).startsWith('paw:') ? def(stage.fx) : null);

export const songData = () => (state.song && state.song.song) || null;

export function channels() {
  const song = songData();
  if (!song) return [];
  return [
    ...Object.keys(song.tracks || {}).map((name) => 'track:' + name),
    ...Object.keys(song.returns || {}).map((name) => 'return:' + name),
    'master',
  ];
}

export const kindOf = (target) => (target === 'master' ? 'master' : target.startsWith('return:') ? 'return' : 'track');
export const nameOf = (target) => (target === 'master' ? 'Master' : target.slice(target.indexOf(':') + 1));
export const channelName = (target) => (target.startsWith('return:') ? nameOf(target) + ' return' : nameOf(target));

export function holder(target) {
  const song = songData();
  if (!song) return null;
  if (target === 'master') return song.master || {};
  if (target.startsWith('return:')) return (song.returns || {})[nameOf(target)] || null;
  return (song.tracks || {})[nameOf(target)] || null;
}

// A return may still name a preset chain as text; then there is no list of stages to show.
export function chainOf(target) {
  const item = holder(target);
  const chain = item && item[target.startsWith('return:') ? 'chain' : 'fx'];
  return Array.isArray(chain) ? chain : [];
}

export const stageOf = (target, id) => chainOf(target).find((stage) => stage && stage.id === id) || null;
export const isLocked = (target) => kindOf(target) === 'track' && Boolean(holder(target)?.locked);

export function toolTitle(target, stage) {
  const found = stageDef(stage);
  const label = namedEffect(stage) || (found ? found.label : String(stage.fx));
  if (stage.id && stage.id.startsWith('duck-') && stage.key?.track) return 'Duck from ' + stage.key.track;
  const same = chainOf(target).filter((other) => other.fx === stage.fx && !String(other.id || '').startsWith('duck-') && (namedEffect(other) || label) === label);
  return same.length > 1 ? label + ' ' + (same.findIndex((other) => other.id === stage.id) + 1) : label;
}

/** What to call a stage in a list: a built-in tool by its label, anything else by its own name. */
export function stageName(target, stage) {
  if (!stage || !stage.fx) return 'FX';
  if (!String(stage.fx).startsWith('paw:')) return String(stage.fx);
  if (stageDef(stage)) return toolTitle(target, stage);
  const bare = String(stage.fx).slice(4);
  return bare.charAt(0).toUpperCase() + bare.slice(1);
}

// A knob move heard at once; the song is saved when the hand lets go.
export function liveSet(target, toolId, name, value) {
  draft();
  const core = live.core;
  if (!core || !core.layout) return false;
  const full = (target === 'master' ? 'master' : target) + '/' + toolId;
  const found = core.layout.tools.find((tool) => tool.name === full);
  if (!found) return false;
  if (kindOf(target) === 'track') core.set(nameOf(target), toolId, name, value);
  else core.node.port.postMessage({ type: 'set', node: found.node, name, value });
  return true;
}

async function applyHere(changed) {
  const id = state.songId;
  const before = songData();
  const next = await getJson('/api/song?id=' + enc(id) + '&fresh=1');
  if (state.songId !== id) return;
  state.song = next;
  if (state.loaded !== undefined) state.loaded = next;
  syncMix();
  for (const target of changed) {
    if (kindOf(target) !== 'track') continue;
    const name = nameOf(target);
    const was = before?.tracks?.[name] || {};
    const now = next.song.tracks?.[name] || {};
    const ids = (item) => JSON.stringify((item.fx || []).map((stage) => stage && stage.id));
    hooks.syncFxAutomation?.(name, ids(was) !== ids(now));
  }
  live.apply();
  if (live.ctx) await live.load();
}

const stale = (error) => error.code === 'stale_channel';

async function send(ops, options) {
  const targets = [...new Set(ops.flatMap((op) => (op.op === 'duck' ? op.targets.map((name) => 'track:' + name) : [op.target])).filter(Boolean))];
  const post = () => {
    const base = targets.length === 1 ? versions.bases[targets[0]] : versions.song;
    return postJson('/api/tools/edit', { id: state.songId, ...(targets.length === 1 ? { target: targets[0] } : {}), ops, base, ...(options.why ? { why: options.why } : {}), ...(options.browse ? { browse: options.browse } : {}) });
  };
  if (versions.songId !== state.songId) await loadTable(true, false);
  let result;
  try {
    result = await post();
  } catch (error) {
    if (!stale(error)) throw error;
    // Each operation names only what the person changed, so it applies to the newer version just the same.
    await loadTable(true, false);
    result = await post();
  }
  versions.song = result.base;
  Object.assign(versions.bases, result.bases);
  return result;
}

let sequence = 0;

/** One Undo step. Resolves to the answer, or null when nothing was changed. */
export function edit(ops, options = {}) {
  const songId = state.songId;
  if (!songId || !ops.length) return Promise.resolve(null);
  let done;
  const finished = new Promise((resolve) => { done = resolve; });
  edits.enqueueEditSave(songId, {
    key: 'tools:' + ++sequence,
    group: 'tools',
    run: async () => {
      try {
        const result = await send(ops, options);
        await applyHere(result.targets || []);
        if (typeof hooks.refreshJournal === 'function') await hooks.refreshJournal();
        done(result);
      } catch (error) {
        if (error.code !== 'no_change') setStatus(error.message, true);
        options.onError?.(error);
        done(null);
      }
      redraw();
      hooks.renderAll?.();
    },
  });
  return finished;
}

// Edits of one tool.
// What a row under All controls needs for its automation key; nothing where a lane can't be written.
export const automationOf = (target, stage, control, path = control.name) => {
  if (kindOf(target) !== 'track' || !control.automatable || control.structural || (control.scale !== 'linear' && control.scale !== 'log')) return {};
  return {
    automate: () => hooks.showAutomation?.(target, stage.id, path),
    automated: Boolean(holder(target)?.automation?.fx?.some((lane) => lane.tool === stage.id && lane.param === path)),
  };
};
export const setTool = (target, id, fields, options) => edit([{ op: 'set', target, tool: id, ...fields }], options);
export const setParams = (target, id, params, options) => setTool(target, id, { params }, options);
export const setItem = (target, id, group, item, options) => setTool(target, id, { params: { [group]: [item] } }, options);
export const addTool = (target, tool, extra = {}, options) => edit([{ op: 'add', target, tool, ...extra }], options);
export const removeTool = (target, id, options) => edit([{ op: 'remove', target, tool: id }], options);
