// Turns Learn Mode events into steps a musician can follow. Pure: no DOM, no clock, shared by Studio and the server.

import { intervalName as stepsName, speedWord } from './clip/names.js';

const read = (label) => ({ family: 'read', label, readOnly: () => true });
const edit = (family, label, extra = {}) => ({ family, label, readOnly: () => false, ...extra });
const statusOnly = (family, label) => ({ family, label, readOnly: (args) => !args || args.action === 'status' });

export const ACTIONS = {
  'get.config': read('Studio settings'),
  'get.doctor': read('engine check'),
  'get.songs': read('song list'),
  'get.song': read('song: tracks and settings'),
  'get.storage': read('song folder size'),
  storage: { family: 'setup', label: 'Looked after the song folder', readOnly: (args) => args?.action === 'usage' || args?.action === 'list' },
  'get.tags': read('list of renders'),
  'get.raw': read('render files'),
  'get.live.returns': read('returns for Live'),
  'get.live.same': read('whether a render still matches the song'),
  'get.live.print': read('a printed track for Live'),
  'get.render': read('render details'),
  'get.peaks': read('waveform overview'),
  'get.midi': read('notes'),
  'get.midi.all': read('notes of every track'),
  'get.journal': read('change journal'),
  'get.jobs': read('background jobs'),
  'jobs.cancel': edit('setup', 'Cancelled a job'),
  'get.worker': read('generation worker status'),
  'get.audio': read('audio of a render'),
  'get.take': read('take details'),
  'get.analyze': read('sound analysis'),
  'get.abc': read('ABC notation'),
  'get.clip': read('audio clips'),
  'get.clip.parts': read('clip audio for Live'),
  'get.clip.audio': read('audio of a clip'),
  'get.clip.repairs': read('repair tools'),
  'get.clip.problems': read('problems in a recording'),
  'get.clip.listen': read('what a repair changes'),
  'clip.edit': edit('clips', 'Edited clips'),
  'get.clip.words': read('the word finder'),
  'clip.words': edit('clips', 'Put words on a clip'),
  'clip.words.download': edit('setup', 'Downloaded the word finder'),
  'get.models': read('model catalogue'),
  'get.plugins': read('plug-in list'),
  'get.instruments': read('instrument list'),
  'get.track.automation': read('automation lanes'),
  'get.track.print': read('whether a track is printed as it is now'),
  'get.song.sections': read('sections'),
  'get.master.reference': read('master reference'),
  'get.master.candidates': read('master candidates'),
  'get.master.ai': read('AI master status'),
  'get.measure': read('loudness measurement'),
  'get.fx.schema': read('effect parameter list'),
  'get.fx.presets': read('effect presets'),
  'get.snapshots': read('snapshot list'),
  'get.history': read('change history'),
  'get.compare': read('comparison state'),
  'get.commands': read('native operation list'),
  'get.versions.list': read('track snapshots'),
  'get.context': read('what the musician has selected'),
  'get.tools': read('pawmusic tools and channels'),
  'get.shelf': read('the shelf of sounds'),
  'get.tools.measure': read('a measurement of a passage'),
  'tools.edit': edit('fx', 'Changed pawmusic tools'),
  'tools.try': read('level-matched proposals'),
  'tools.masters': read('three masters as files'),
  'tools.keep': edit('mix', 'Kept a proposal'),
  'get.tools.settings': read('saved settings'),
  'tools.settings.save': edit('project', 'Saved a setting'),
  'tools.settings.apply': edit('fx', 'Applied a saved setting'),
  'tools.settings.rename': edit('project', 'Renamed a saved setting'),
  'tools.settings.delete': edit('project', 'Deleted a saved setting'),
  'tools.state': edit('fx', 'Switched a quick state'),
  'tools.suggest': read('suggestions from measurements'),
  levels: edit('project', 'Kept the automatic levels', { readOnly: (args) => !args?.lanes }),
  abc: edit('notes', 'Wrote ABC notation', { notes: true }),
  'models.install': edit('setup', 'Installed a model'),
  'models.runtime': edit('setup', 'Changed the model runtime'),
  'track.engine': edit('track', 'Changed the instrument'),
  'track.fx': edit('fx', 'Changed the effect chain'),
  'track.sends': edit('mix', 'Changed sends'),
  'song.returns': edit('mix', 'Changed return buses'),
  'track.update': edit('mix', 'Changed a track'),
  'track.add': edit('track', 'Added a track', { wide: true }),
  'shelf.add': edit('fx', 'Added from the shelf', { wide: true }),
  'track.remove': edit('track', 'Removed a track', { wide: true }),
  'track.lock': edit('track', 'Changed a track lock'),
  midi: edit('notes', 'Wrote notes', { notes: true }),
  'midi.review': read('review of notes'),
  'get.midi.check': read('the note checker'),
  'midi.check': read('notes checked against a recording'),
  'midi.check.listen': read('a proposed note change'),
  'get.midi.check.audio': read('audio of a proposed change'),
  'midi.check.download': edit('setup', 'Downloaded the note checker'),
  'midi.check.apply': edit('notes', 'Corrected notes', { notes: true }),
  'song.set': edit('project', 'Changed song settings'),
  recover: edit('project', 'Recovered stems into a song'),
  'get.batch.settings': read('saved settings for many files'),
  'get.batch.report': read('the report of a batch'),
  'batch.plan': read('what a batch would do'),
  'batch.run': edit('project', 'Processed a folder of files'),
  'version.prepare': edit('compare', 'Prepared a version to listen to'),
  snapshot: edit('history', 'Saved a snapshot'),
  render: edit('render', 'Rendered the song'),
  generate: edit('generate', 'Generated a part'),
  'worker.local.start': edit('setup', 'Started the local worker'),
  'worker.local.stop': edit('setup', 'Stopped the local worker'),
  'worker.colab.start': edit('setup', 'Started a Colab worker'),
  'worker.colab.stop': edit('setup', 'Stopped the Colab worker'),
  'track.automation': edit('automation', 'Changed automation'),
  'song.sections': edit('project', 'Changed sections'),
  'song.master': edit('master', 'Changed the master'),
  'song.loop': edit('transport', 'Changed the loop'),
  'master.reference': edit('master', 'Changed the master reference'),
  'master.candidates': edit('master', 'Built master candidates'),
  'master.ai': edit('master', 'Ran the AI master'),
  'midi.ops': edit('notes', 'Edited notes', { notes: true }),
  undo: edit('history', 'Undid a change', { wide: true }),
  redo: edit('history', 'Redid a change', { wide: true }),
  'history.take-back': edit('history', 'Took back chosen changes', { wide: true }),
  'snapshot.restore': edit('history', 'Restored a snapshot', { wide: true }),
  export: edit('render', 'Exported a render'),
  compare: statusOnly('compare', 'Used version compare'),
  transport: statusOnly('transport', 'Used the transport'),
  command: edit('unknown', 'Ran a native operation', { wide: true }),
  'versions.snapshot': edit('history', 'Saved a track snapshot'),
  'versions.prepare': edit('compare', 'Prepared a track version'),
  'versions.restore': edit('history', 'Restored tracks from a snapshot', { wide: true }),
};

const tool = (action, extra = {}) => ({ action, ...(ACTIONS[action] || edit('unknown', action)), ...extra });

export const TOOLS = {
  studio_open: { action: 'studio.open', family: 'setup', label: 'Opened Studio', readOnly: () => true },
  studio_close: { action: 'studio.close', family: 'setup', label: 'Closed Studio', readOnly: () => true },
  studio_action: { action: 'studio.action', family: 'unknown', label: 'Studio action', readOnly: () => false, nested: true },
  studio_status: { action: 'studio.status', ...read('songs and engine status') },
  studio_song: tool('get.song'),
  studio_journal: tool('get.journal'),
  studio_write_midi: tool('midi'),
  studio_add_track: tool('track.add'),
  studio_render: tool('render'),
  studio_jobs: tool('get.jobs'),
  studio_snapshot: tool('snapshot'),
  studio_list_plugins: tool('get.plugins'),
  studio_instruments: tool('get.instruments'),
  studio_set_engine: tool('track.engine'),
  studio_set_fx: tool('track.fx'),
  studio_set_sends: tool('track.sends'),
  studio_set_returns: tool('song.returns'),
  studio_analyze: tool('get.analyze'),
  studio_abc_read: tool('get.abc'),
  studio_abc_write: tool('abc'),
  studio_models: tool('get.models'),
  studio_get_automation: tool('get.track.automation'),
  studio_set_automation: tool('track.automation'),
  studio_set_master: tool('song.master'),
  studio_sections: tool('song.sections', { readOnly: (args) => !args || args.sections === undefined }),
  studio_measure: tool('get.measure'),
  studio_fx_schema: tool('get.fx.schema'),
  studio_midi_ops: tool('midi.ops'),
  studio_undo: tool('undo'),
  studio_redo: tool('redo'),
  studio_restore_snapshot: tool('snapshot.restore'),
  studio_master_reference: tool('master.reference', { readOnly: (args) => !args || !Object.prototype.hasOwnProperty.call(args, 'path') }),
  studio_master_candidates: tool('master.candidates', { intent: false }),
  studio_master_ai: tool('get.master.ai'),
  studio_storage: { action: 'studio.storage', family: 'setup', label: 'Looked after the song folder', readOnly: (args) => !args || args.action === 'usage' || args.action === 'list' },
  studio_say: { action: 'studio.say', family: 'setup', label: 'Said what comes next', readOnly: () => true },
  studio_ask: { action: 'studio.ask', family: 'setup', label: 'Asked you something', readOnly: () => true },
};

// Stated intent is offered only on calls that change something the person can hear or see.
export function intentApplies(name) {
  const info = TOOLS[name];
  return Boolean(info) && info.intent !== false && !['read', 'setup'].includes(info.family);
}

export function toolInfo(name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,60}$/.test(name)) return null;
  return TOOLS[name] || { action: 'mcp.' + name, family: 'unknown', label: 'Ran ' + name, readOnly: () => false, unknown: true };
}

const MINUS = '\u2212';
const signed = (text) => text.replace('-', MINUS);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

export function fmtDb(value) {
  if (value === undefined || value === null) return 'off';
  if (!finite(value)) return String(value);
  return signed((value > 0 ? '+' : '') + value.toFixed(1)) + ' dB';
}

export function fmtPan(value) {
  if (!finite(value)) return String(value);
  const percent = Math.round(value * 100);
  return percent === 0 ? 'C' : (percent < 0 ? 'L' : 'R') + Math.abs(percent);
}

const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const pitchName = (pitch) => NAMES[((pitch % 12) + 12) % 12] + (Math.floor(pitch / 12) - 1);

export function barOf(beat, beatsPerBar = 4) {
  const bar = Math.floor(beat / beatsPerBar + 1e-9);
  const within = Math.round((beat - bar * beatsPerBar) * 100) / 100;
  return { bar: bar + 1, beat: within + 1 };
}

export function barSpan(firstBeat, lastBeat, beatsPerBar = 4) {
  const first = barOf(firstBeat, beatsPerBar).bar;
  const last = Math.max(first, barOf(Math.max(firstBeat, lastBeat - 1e-6), beatsPerBar).bar);
  return first === last ? 'bar ' + first : 'bars ' + first + '–' + last;
}

const fxName = (stage) => (stage && typeof stage === 'object' ? String(stage.fx || stage.name || stage.type || 'effect') : String(stage));
const pointsOf = (lane) => (Array.isArray(lane) ? lane : lane && Array.isArray(lane.points) ? lane.points : []);
const pointBar = (point) => (Array.isArray(point) ? point[0] : point && finite(point.bar) ? point.bar : null);
const pointKey = (point) => JSON.stringify(Array.isArray(point) ? point : [point?.bar, point?.value]);

// Automation points sit on bar positions (0 = the downbeat of ruler bar 1). A move between 8.0 and 12.0
// happens in ruler bars 9 to 12; the point at 12.0 is where bar 13 starts at the new level.
function barsLabel(span) {
  if (!span) return null;
  const first = Math.floor(span[0]) + 1;
  const last = Math.max(first, Math.ceil(span[1]));
  return first === last ? 'bar ' + first : 'bars ' + first + '–' + last;
}

// The musical outline of a gain lane: a dip or lift that returns, or a fade that ends elsewhere.
function gainShape(points) {
  const values = pointsOf(points).map((p) => Number(Array.isArray(p) ? p[1] : p?.value)).filter(finite);
  if (values.length < 2) return null;
  const first = values[0];
  const last = values.at(-1);
  const low = Math.min(...values);
  const high = Math.max(...values);
  if (Math.abs(last - first) < 0.05) {
    if (low < first - 0.05) return { kind: 'dip', db: low };
    if (high > first + 0.05) return { kind: 'lift', db: high };
    return null;
  }
  return { kind: last < first ? 'fade-down' : 'fade-up', db: last };
}

// A gain lane sets the level itself: while it has points, Studio's playback (live.js) and the engine (daw.py)
// play the lane's value instead of the fader, holding the first point's value before it and the last after it.
// So the lane is read against the fader it replaces, never on its own.
function gainLane(points, fader) {
  const pts = pointsOf(points).map((p) => [Number(pointBar(p)), Number(Array.isArray(p) ? p[1] : p?.value)]).filter(([b, v]) => finite(b) && finite(v)).sort((a, b) => a[0] - b[0]);
  if (!pts.length || !finite(fader)) return null;
  const values = pts.map(([, v]) => v);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const lane = { fader, first: values[0], last: values.at(-1), low, high };
  const under = fader - low;
  const over = high - fader;
  lane.kind = over <= 0.05 && under > 0.05 ? 'duck' : under <= 0.05 && over > 0.05 ? 'raise' : over > 0.05 ? 'mixed' : 'same';
  if (lane.kind === 'duck' || lane.kind === 'raise') {
    const depth = lane.kind === 'duck' ? low : high;
    const at = pts.map(([, v], i) => (Math.abs(v - depth) <= 0.05 ? i : -1)).filter((i) => i >= 0);
    if (at.at(-1) - at[0] === at.length - 1) {
      lane.from = at[0] === 0 ? 0 : pts[at[0]][0];
      lane.to = at.at(-1) === pts.length - 1 ? null : pts[at.at(-1)][0];
    }
  }
  return lane;
}

function laneSpan(lane) {
  if (lane.from === undefined) return '';
  const first = Math.floor(lane.from) + 1;
  if (lane.to === null) return lane.from === 0 ? ' throughout' : ' from bar ' + first + ' to the end';
  const last = Math.max(first, Math.ceil(lane.to));
  return first === last ? ' in bar ' + first : ' in bars ' + first + '–' + last;
}

function gainLaneTitle(track, lane) {
  const fader = 'its ' + fmtDb(lane.fader) + ' fader';
  if (lane.kind === 'duck') return 'Ducked ' + track + ' ' + (lane.fader - lane.low).toFixed(1) + ' dB under ' + fader + laneSpan(lane);
  if (lane.kind === 'raise') return 'Raised ' + track + ' ' + (lane.high - lane.fader).toFixed(1) + ' dB above ' + fader + laneSpan(lane);
  if (lane.kind === 'mixed') return 'Set ' + track + '’s gain lane to ' + fmtDb(lane.low) + ' … ' + fmtDb(lane.high) + ', replacing ' + fader;
  return 'Set ' + track + '’s gain lane at ' + fader + ' level';
}

function changedBars(before, after) {
  const a = pointsOf(before);
  const b = pointsOf(after);
  const left = new Set(a.map(pointKey));
  const right = new Set(b.map(pointKey));
  const touched = [...a.filter((p) => !right.has(pointKey(p))), ...b.filter((p) => !left.has(pointKey(p)))].map(pointBar).filter(finite);
  return touched.length ? [Math.min(...touched), Math.max(...touched)] : null;
}

const plain = (value) => {
  if (value === undefined) return 'none';
  if (value === null) return 'none';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (finite(value)) return String(Math.round(value * 1000) / 1000);
  if (typeof value === 'string') return value.slice(0, 40);
  if (Array.isArray(value)) return value.length + (value.length === 1 ? ' item' : ' items');
  return 'set';
};

const MASTER_LABELS = { gain_db: ['Master gain', 'db'], ceiling_db: ['Limiter ceiling', 'db'], true_peak_ceiling_dbtp: ['True-peak ceiling', 'dbtp'], loudness_target_lufs: ['Loudness target', 'lufs'], limiter: ['Limiter', ''], normalize: ['Normalize', ''], tail_pad_s: ['Tail', 's'], sidechain: ['Sidechain', ''], fx: ['Master effects', 'fx'], reference: ['Reference', 'ref'] };

function fmtUnit(value, unit) {
  if (unit === 'db') return fmtDb(value);
  if (unit === 'dbtp') return finite(value) ? signed(value.toFixed(1)) + ' dBTP' : plain(value);
  if (unit === 'lufs') return finite(value) ? signed(value.toFixed(1)) + ' LUFS' : 'none';
  if (unit === 's') return finite(value) ? value.toFixed(1) + ' s' : plain(value);
  if (unit === 'fx') return Array.isArray(value) && value.length ? value.map(fxName).join(' → ') : 'empty';
  if (unit === 'ref') return value ? 'set' : 'none';
  return plain(value);
}

function deltaDb(before, after) {
  if (!finite(before) || !finite(after)) return null;
  const delta = Math.round((after - before) * 10) / 10;
  return delta === 0 ? null : signed((delta > 0 ? '+' : '') + delta.toFixed(1)) + ' dB';
}

const TOOL_NAMES = { eq: 'EQ', comp: 'compressor', multiband: 'multiband compressor', gate: 'gate', limit: 'limiter', trim: 'trim', strip: 'channel strip', drive: 'drive', reverb: 'reverb', delay: 'delay', room: 'room' };
const UNITS = { db: ' dB', ms: ' ms', hz: ' Hz', pct: ' %' };

const isTool = (stage) => Boolean(stage) && typeof stage.fx === 'string' && stage.fx.startsWith('paw:');
export const toolName = (kind) => TOOL_NAMES[String(kind).slice(4)] || String(kind).slice(4);

function controlName(name) {
  const [, stem, unit] = /^(.*?)(?:_(db|ms|hz|pct))?$/.exec(name);
  return { label: (stem || name).replace(/_/g, ' '), unit: UNITS[unit] || '' };
}

function controlValue(value, unit) {
  if (finite(value)) return signed(String(Math.round(value * 100) / 100)) + unit;
  return value === undefined || value === null ? 'default' : plain(value);
}

const sourceName = (key) => (key ? (key.from || [key]).map((item) => item.track || item.return).filter(Boolean).join(' and ') || 'another track' : 'nothing');

// One entry per control of a built-in tool that changed, so a step names tool, control and both values.
function toolChanges(before, after, owner, target) {
  const a = (Array.isArray(before) ? before : []).filter(isTool);
  const b = (Array.isArray(after) ? after : []).filter(isTool);
  const old = new Map(a.map((stage) => [stage.id, stage]));
  const now = new Set(b.map((stage) => stage.id));
  const out = [];
  const value = (stage, label, from, to, unit, extra = {}) => out.push({ label: owner + ' ' + toolName(stage.fx) + ' ' + label, before: controlValue(from, unit), after: controlValue(to, unit), target: { ...target, stage: stage.id, control: label }, tool: toolName(stage.fx), owner, control: label, ...extra });
  for (const stage of b) {
    const was = old.get(stage.id);
    if (!was || was.fx !== stage.fx) {
      const settings = Object.entries(stage.params || {}).map(([name, v]) => controlName(name).label + ' ' + (Array.isArray(v) ? plain(v) : controlValue(v, controlName(name).unit)));
      if (stage.key) settings.unshift('listens to ' + sourceName(stage.key));
      out.push({ label: owner + ' ' + toolName(stage.fx), before: 'none', after: 'added', detail: settings.slice(0, 8), target: { ...target, stage: stage.id }, tool: toolName(stage.fx), owner, added: true, source: stage.key ? sourceName(stage.key) : null });
      continue;
    }
    for (const name of new Set([...Object.keys(was.params || {}), ...Object.keys(stage.params || {})])) {
      const from = was.params?.[name];
      const to = stage.params?.[name];
      if (JSON.stringify(from) === JSON.stringify(to)) continue;
      if (!Array.isArray(from) && !Array.isArray(to)) {
        value(stage, controlName(name).label, from, to, controlName(name).unit);
        continue;
      }
      const items = new Map((from || []).map((item) => [item.id, item]));
      for (const item of to || []) {
        const prior = items.get(item.id);
        items.delete(item.id);
        for (const key of Object.keys({ ...prior, ...item })) {
          if (key === 'id' || JSON.stringify(prior?.[key]) === JSON.stringify(item[key])) continue;
          if (key === 'key') value(stage, name.replace(/s$/, '') + ' ' + item.id + ' listens to', sourceName(prior?.key), sourceName(item.key), '');
          else value(stage, name.replace(/s$/, '') + ' ' + item.id + ' ' + controlName(key).label, prior?.[key], item[key], controlName(key).unit);
        }
      }
      for (const id of items.keys()) value(stage, name.replace(/s$/, '') + ' ' + id, 'present', 'removed', '');
    }
    for (const field of ['bypass', 'mix', 'scope', 'auto_level', 'out_db', 'link']) {
      if (JSON.stringify(was[field]) !== JSON.stringify(stage[field])) value(stage, controlName(field).label, was[field], stage[field], controlName(field).unit);
    }
    if (JSON.stringify(was.key) !== JSON.stringify(stage.key)) value(stage, 'listens to', sourceName(was.key), sourceName(stage.key), '');
  }
  for (const stage of a) if (!now.has(stage.id)) out.push({ label: owner + ' ' + toolName(stage.fx), before: 'present', after: 'removed', target, tool: toolName(stage.fx), owner, removed: true });
  return out;
}

function toolLaneChanges(before, after, owner, target) {
  const lanes = (list) => new Map((Array.isArray(list) ? list : []).filter((lane) => lane.tool).map((lane) => [lane.tool + ' ' + lane.param, lane]));
  const a = lanes(before);
  const b = lanes(after);
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((key) => JSON.stringify(a.get(key)?.points) !== JSON.stringify(b.get(key)?.points))
    .map((key) => {
      const span = changedBars(a.get(key), b.get(key));
      return { label: owner + ' ' + key + ' automation', before: pointsOf(a.get(key)).length + ' points', after: pointsOf(b.get(key)).length + ' points', bars: barsLabel(span), target };
    });
}

// The list of steps for a chain that holds built-in tools, or null for the older effects.
function chainChanges(change) {
  const [root, id, field, sub] = change.path;
  const { before, after } = change;
  const chain = (root === 'tracks' && field === 'fx') || (root === 'returns' && field === 'chain') || (root === 'master' && id === 'fx');
  const owner = root === 'master' ? 'master' : id;
  const target = root === 'tracks' ? { kind: 'inserts', track: id } : root === 'returns' ? { kind: 'return', bus: id } : { kind: 'master', field: 'fx' };
  if (chain && [...(Array.isArray(before) ? before : []), ...(Array.isArray(after) ? after : [])].some(isTool)) {
    const changes = toolChanges(before, after, owner, target);
    return changes.length ? changes : null;
  }
  if (root === 'master' ? id === 'automation' && field === 'fx' : field === 'automation' && sub === 'fx') {
    const changes = toolLaneChanges(before, after, owner, target);
    return changes.length ? changes : null;
  }
  return null;
}

// A channel's first automation or send arrives as one object; its lanes and buses are named one by one.
function lanesApart(change) {
  const path = change.path || [];
  const depth = path[0] === 'master' ? 1 : path[0] === 'tracks' || path[0] === 'returns' ? 2 : -1;
  const whole = path[depth] === 'automation' ? [depth + 1, depth + 2] : [depth + 1];
  if (change.truncated || !['automation', 'sends'].includes(path[depth]) || !whole.includes(path.length) || (path.length > depth + 1 && path[depth + 1] !== 'sends')) return [change];
  const { before, after } = change;
  return [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])]
    .filter((key) => JSON.stringify(before?.[key]) !== JSON.stringify(after?.[key]))
    .flatMap((key) => lanesApart({ path: [...path, key], before: before?.[key], after: after?.[key] }));
}

// A track without a list of clips plays its whole recording as one; clips are named c1, c2… when unnamed.
const namedClips = (list) => (Array.isArray(list) && list.length ? list : [{ start_bar: 0 }]).map((clip, i) => ({ id: clip.id || 'c' + (i + 1), ...clip }));

const percentOf = (value) => Math.round(value * 100) + ' %';
const secondsOf = (value) => Math.round(value * 100) / 100 + ' s';
const stOf = (value) => (value ? signed(String(value)) + ' st' : 'as sung');
// Each clip setting: how a musician would call it, the value when it was never set, and how it reads.
const CLIP_SETTINGS = [
  ['start_bar', 'start', 0, (v) => 'bar ' + Math.round((v + 1) * 100) / 100],
  ['trim_start_s', 'trimmed at the start', 0, secondsOf],
  ['trim_end_s', 'end', null, (v) => (v === null ? 'end of the take' : secondsOf(v))],
  ['gain_db', 'clip gain', 0, fmtDb],
  ['fade_in_s', 'fade in', 0, secondsOf],
  ['fade_out_s', 'fade out', 0, secondsOf],
  ['fade_in_shape', 'fade in shape', 'equal_gain', (v) => v.replace(/_/g, ' ')],
  ['fade_out_shape', 'fade out shape', 'equal_gain', (v) => v.replace(/_/g, ' ')],
  ['stretch', 'length', 1, percentOf],
];
const TUNE_SETTINGS = [
  ['amount', 'pitch correction', 0, percentOf],
  ['speed_ms', 'correction speed', 40, (v) => speedWord(v)],
  ['vibrato', 'vibrato', 1, percentOf],
  ['drift', 'drift', 1, percentOf],
  ['transpose', 'transpose', 0, stOf],
  ['formant', 'formant', 0, stOf],
];
// The key the notes are pulled to; unnamed, correction has none of its own.
const keyOf = (tune) => (tune?.scale === 'chromatic' ? 'any note' : [tune?.key, tune?.scale?.replace(/_/g, ' ')].filter(Boolean).join(' ') || 'none');
const LINES = [['level', 'level line'], ['pitch_line', 'pitch line'], ['stretch_line', 'stretch line']];
const pointCount = (list) => (list?.length || 0) + (list?.length === 1 ? ' point' : ' points');
const voiceName = (voice) => (voice.notes ? 'voice singing ' + (voice.from_track ? voice.from_track + '’s notes' : 'given notes') : 'voice ' + stepsName(voice.steps ?? 2));
const fxWords = (fx) => Object.keys(fx || {}).map((name) => (name === 'reverse' ? 'reverse reverb' : name)).join(', ') || 'none';

function wordItems(where, before = [], after = []) {
  if (before.length !== after.length) return [{ what: where + 'words', before: String(before.length), after: String(after.length) }];
  const out = [];
  after.forEach((word, i) => {
    const was = before[i];
    const name = where + '“' + word.text + '”';
    if (was.text !== word.text) out.push({ what: where + 'word ' + (i + 1), before: was.text, after: word.text });
    if ((was.db || 0) !== (word.db || 0)) out.push({ what: name + ' level', before: fmtDb(was.db || 0), after: fmtDb(word.db || 0) });
    if (JSON.stringify(was.fx || {}) !== JSON.stringify(word.fx || {})) out.push({ what: name + ' effects', before: fxWords(was.fx), after: fxWords(word.fx) });
    if (was.a !== word.a || was.b !== word.b) out.push({ what: name + ' time', before: secondsOf(was.a) + ' to ' + secondsOf(was.b), after: secondsOf(word.a) + ' to ' + secondsOf(word.b) });
  });
  return out;
}

function noteItems(where, before, after) {
  if (!after) return before ? [{ what: where + 'notes', before: 'changed by hand', after: 'as sung' }] : [];
  const out = [];
  after.forEach((note, i) => {
    // Before the first edit the clip keeps no list: each note is then as sung.
    const was = before?.[i] || { a: note.a, b: note.b, pitch: note.pitch };
    if (JSON.stringify(was) === JSON.stringify(note)) return;
    const name = where + 'note ' + (i + 1);
    const at = (n) => pitchName(Math.round(n.to ?? n.pitch));
    if ((was.to ?? was.pitch) !== (note.to ?? note.pitch)) out.push({ what: name, before: at(was), after: at(note) });
    if ((was.start ?? was.a) !== (note.start ?? note.a) || (was.end ?? was.b) !== (note.end ?? note.b)) {
      out.push({ what: name + ' time', before: secondsOf(was.start ?? was.a) + ' to ' + secondsOf(was.end ?? was.b), after: secondsOf(note.start ?? note.a) + ' to ' + secondsOf(note.end ?? note.b) });
    }
    for (const [key, label, , show] of TUNE_SETTINGS) {
      if (was[key] !== note[key]) out.push({ what: name + ' ' + label, before: was[key] === undefined ? 'as the clip' : show(was[key]), after: note[key] === undefined ? 'as the clip' : show(note[key]) });
    }
  });
  return out;
}

const REPAIR_NAMES = { clicks: 'click removal', hum: 'hum removal', declip: 'clipped peak repair', denoise: 'noise clean-up', paint: 'paint out', guitar: 'guitar noise removal', bleed: 'bleed removal' };

// The repairs kept on a clip, which are applied in their order. Each is told as what happened to the track.
function repairItems(where, a = [], b = []) {
  const out = [];
  const say = (step, did) => {
    const name = REPAIR_NAMES[step.tool] || 'repair';
    out.push({ said: name.charAt(0).toUpperCase() + name.slice(1) + ' ' + did, clip: where.trim() });
  };
  for (const step of b) {
    const was = a.find((other) => other.id === step.id);
    if (!was) say(step, 'added to');
    else {
      if ((was.on === false) !== (step.on === false)) say(step, step.on === false ? 'switched off on' : 'switched back on for');
      if (JSON.stringify([was.params, was.from]) !== JSON.stringify([step.params, step.from])) say(step, 'changed on');
    }
  }
  for (const step of a) if (!b.some((other) => other.id === step.id)) say(step, 'removed from');
  if (!out.length && a.some((step, i) => step.id !== b[i]?.id)) out.push({ said: 'Repair order changed on', clip: where.trim() });
  return out;
}

function clipItems(where, a, b) {
  const out = [];
  const setting = ([key, label, fallback, show], x, y) => {
    const was = x?.[key] ?? fallback;
    const now = y?.[key] ?? fallback;
    if (was !== now) out.push({ what: where + label, before: show(was), after: show(now) });
  };
  for (const item of CLIP_SETTINGS) setting(item, a, b);
  out.push(...repairItems(where, a.repair, b.repair));
  for (const item of TUNE_SETTINGS) setting(item, a.tune, b.tune);
  if (keyOf(a.tune) !== keyOf(b.tune)) out.push({ what: where + 'key', before: keyOf(a.tune), after: keyOf(b.tune) });
  for (const [key, label] of LINES) {
    if (JSON.stringify(a[key] || []) !== JSON.stringify(b[key] || [])) out.push({ what: where + label, before: pointCount(a[key]), after: pointCount(b[key]) });
  }
  out.push(...noteItems(where, a.notes, b.notes));
  const was = a.harmonies || [];
  const now = b.harmonies || [];
  for (let i = 0; i < Math.max(was.length, now.length); i += 1) {
    if (JSON.stringify(was[i]) === JSON.stringify(now[i])) continue;
    const name = where + 'harmony ' + (i + 1);
    if (!was[i] || !now[i]) out.push({ what: name, before: was[i] ? voiceName(was[i]) : 'none', after: now[i] ? voiceName(now[i]) : 'removed' });
    else {
      const say = (v) => voiceName(v) + ', ' + fmtDb(v.level_db ?? -6) + (v.mute ? ', off' : '');
      out.push({ what: name, before: say(was[i]), after: say(now[i]) });
    }
  }
  out.push(...wordItems(where, a.words, b.words));
  return out;
}

// What an edit did to a track's clips, in the words of the clip view.
function clipRow(id, before, after, t) {
  const a = namedClips(before);
  const b = namedClips(after);
  const target = { kind: 'clips', ...t };
  const where = (clip) => (Math.max(a.length, b.length) > 1 ? clip.id + ' ' : '');
  const items = [];
  for (const clip of b) {
    const was = a.find((other) => other.id === clip.id);
    if (!was) items.push({ what: 'clip ' + clip.id, before: 'none', after: 'added' });
    else items.push(...clipItems(where(clip), was, clip));
  }
  for (const clip of a) if (!b.some((other) => other.id === clip.id)) items.push({ what: 'clip ' + clip.id, before: 'present', after: 'removed' });
  if (!items.length) return { label: id + ' clips', before: plain(before), after: plain(after), target };
  const [first, ...rest] = items;
  const sentence = (item) => item.said + ' ' + [id, item.clip].filter(Boolean).join(' ');
  const detail = rest.length ? rest.slice(0, 8).map((item) => (item.said ? sentence(item) : item.what + ' ' + item.before + ' → ' + item.after)) : undefined;
  if (first.said) return { label: sentence(first), before: '', after: '', said: true, detail, target };
  return { label: id + ' ' + first.what, before: first.before, after: first.after, detail, target };
}

function describeChange(change, ctx) {
  const tools = change.truncated ? null : chainChanges(change);
  if (tools) return tools;
  const [root, id, field, ...rest] = change.path;
  // The letters' memory and the format a save marks are bookkeeping; what a switch changes shows as the tool's own controls.
  if (root === 'schema_version' || field === 'quick_states' || (root === 'master' && id === 'quick_states')) return null;
  const { before, after } = change;
  if (change.truncated) return { label: change.truncated + ' more changes', before: '', after: '', target: null };
  if (root === 'tracks' && id && field === undefined) {
    return after === undefined
      ? { label: 'Track ' + id, before: 'present', after: 'removed', target: { kind: 'track', track: id }, removed: true }
      : { label: 'Track ' + id, before: 'none', after: 'added (' + (after?.engine?.name || after?.kind || 'track') + ')', target: { kind: 'track', track: id } };
  }
  if (root === 'tracks') {
    const t = { track: id };
    if (field === 'gain_db') return { label: id + ' fader', before: fmtDb(before), after: fmtDb(after), delta: deltaDb(before, after), target: { kind: 'fader', ...t }, direction: finite(before) && finite(after) ? Math.sign(after - before) : 0 };
    if (field === 'pan') return { label: id + ' pan', before: fmtPan(before), after: fmtPan(after), target: { kind: 'pan', ...t } };
    if (field === 'mute' || field === 'solo') return { label: id + ' ' + field, before: before ? 'on' : 'off', after: after ? 'on' : 'off', target: { kind: field, ...t } };
    if (field === 'sends') {
      const bus = rest[0];
      if (bus === undefined) return { label: id + ' sends', before: plain(before), after: plain(after), target: { kind: 'sends', ...t } };
      return { label: id + ' send to ' + bus, before: fmtDb(before), after: fmtDb(after), delta: deltaDb(before, after), target: { kind: 'send', ...t, bus }, link: { kind: 'return', bus } };
    }
    if (field === 'fx') {
      const a = Array.isArray(before) ? before : [];
      const b = Array.isArray(after) ? after : [];
      const params = [];
      if (a.length === b.length && a.every((stage, i) => fxName(stage) === fxName(b[i]))) {
        a.forEach((stage, i) => {
          for (const key of new Set([...Object.keys(stage || {}), ...Object.keys(b[i] || {})])) {
            if (key === 'fx' || JSON.stringify(stage?.[key]) === JSON.stringify(b[i]?.[key])) continue;
            params.push(fxName(stage) + ' ' + key.replace(/_/g, ' ') + ' ' + plain(stage?.[key]) + ' → ' + plain(b[i]?.[key]));
          }
        });
      }
      return { label: id + ' effects', before: fmtUnit(a, 'fx'), after: fmtUnit(b, 'fx'), detail: params.slice(0, 6), target: { kind: 'inserts', ...t } };
    }
    if (field === 'engine') return { label: id + ' instrument', before: [before?.type, before?.name].filter(Boolean).join(' ') || plain(before), after: [after?.type, after?.name].filter(Boolean).join(' ') || plain(after), target: { kind: 'instrument', ...t } };
    if (field === 'automation') {
      const lane = rest[0] || '';
      const span = changedBars(before, after);
      const gain = lane === 'gain_db' ? gainLane(after, ctx.faders?.[id]) : null;
      const detail = gain ? ['replaces the ' + fmtDb(gain.fader) + ' fader while it has points', 'plays ' + fmtDb(gain.first) + ' before its first point and ' + fmtDb(gain.last) + ' after its last'] : undefined;
      return { label: id + ' ' + (lane === 'gain_db' ? 'gain' : lane.replace(/_/g, ' ')) + ' automation', before: pointsOf(before).length + ' points', after: pointsOf(after).length + ' points', bars: barsLabel(span), shape: lane === 'gain_db' ? gainShape(after) : null, gain, fader: ctx.faders?.[id], detail, target: { kind: 'automation', ...t, lane, bars: span } };
    }
    if (field === 'clips') return clipRow(id, before, after, t);
    if (field === 'locked' || field === 'lock_sha256') return field === 'locked' ? { label: id + ' lock', before: before ? 'locked' : 'unlocked', after: after ? 'locked' : 'unlocked', target: { kind: 'lock', ...t } } : null;
    if (field === 'source') return { label: id + ' source file', before: 'changed', after: 'changed', target: { kind: 'track', ...t } };
    if (field === 'provenance') return null;
    return { label: id + ' ' + [field, ...rest].join(' '), before: plain(before), after: plain(after), target: { kind: 'track', ...t } };
  }
  if (root === 'returns') {
    if (field === 'gain_db') return { label: id + ' return level', before: fmtDb(before), after: fmtDb(after), delta: deltaDb(before, after), target: { kind: 'return', bus: id } };
    return { label: id ? id + ' return' + (field ? ' ' + field : '') : 'Return buses', before: plain(before), after: plain(after), target: { kind: 'return', bus: id } };
  }
  if (root === 'master') {
    const [label, unit] = MASTER_LABELS[id] || ['Master ' + String(id || '').replace(/_/g, ' '), ''];
    return { label, before: fmtUnit(before, unit), after: fmtUnit(after, unit), delta: unit === 'db' ? deltaDb(before, after) : null, target: { kind: 'master', field: id } };
  }
  if (root === 'sections') {
    const name = (list) => (Array.isArray(list) ? list.map((s) => s.name + ' ' + (s.start_bar + 1) + '–' + s.end_bar).join(', ') : 'none');
    return { label: 'Sections', before: name(before), after: name(after), target: { kind: 'sections' } };
  }
  if (root === 'loop') {
    // The loop's settings are one level down: the second step of the path names the setting.
    const bar = (value) => (id === 'start_bar' && finite(value) ? 'bar ' + (value + 1) : id === 'end_bar' && finite(value) ? 'end of bar ' + value : plain(value));
    const label = { start_bar: 'Loop start', end_bar: 'Loop end', tail_wrap_s: 'Loop tail', past_end: 'At the loop end' }[id] || 'Loop';
    // A loop saved without the choice rings over.
    const choice = (value) => (value === 'cut' ? 'Stop there' : 'Ring over into the start');
    const said = id === 'past_end' ? choice : bar;
    return { label, before: said(before), after: said(after), target: { kind: 'loop' } };
  }
  if (root === 'bpm') return { label: 'Tempo', before: plain(before) + ' BPM', after: plain(after) + ' BPM', target: { kind: 'song', field: 'bpm' } };
  if (root === 'key') return { label: 'Key', before: plain(before), after: plain(after), target: { kind: 'song', field: 'key' } };
  if (root === 'bars') return { label: 'Length', before: plain(before) + ' bars', after: plain(after) + ' bars', target: { kind: 'song', field: 'bars' } };
  if (root === 'time_signature') return { label: 'Time signature', before: Array.isArray(before) ? before.join('/') : plain(before), after: Array.isArray(after) ? after.join('/') : plain(after), target: { kind: 'song', field: 'meter' } };
  if (root === 'name') return { label: 'Song name', before: plain(before), after: plain(after), target: { kind: 'song', field: 'name' } };
  return { label: change.path.join(' › ') || 'song', before: plain(before), after: plain(after), target: null };
}

function describeNotes(track, diff, beatsPerBar) {
  const parts = [];
  const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  if (diff.addedCount) parts.push('added ' + count(diff.addedCount, 'note'));
  if (diff.removedCount) parts.push('removed ' + count(diff.removedCount, 'note'));
  if (diff.movedCount) parts.push('moved ' + diff.movedCount);
  if (diff.transposedCount) parts.push('transposed ' + diff.transposedCount);
  if (diff.velocityCount) parts.push('changed velocity of ' + diff.velocityCount);
  if (diff.resizedCount) parts.push('changed length of ' + diff.resizedCount);
  const span = diff.span;
  const where = span ? barSpan(span.firstBeat, span.lastBeat, beatsPerBar) + ', ' + (span.low === span.high ? pitchName(span.low) : pitchName(span.low) + '–' + pitchName(span.high)) : '';
  const detail = [];
  for (const item of diff.transposed.slice(0, 3)) detail.push(pitchName(item.before.pitch) + ' → ' + pitchName(item.after.pitch) + ' at ' + fmtPos(item.before.beat, beatsPerBar));
  for (const item of diff.moved.slice(0, 3)) detail.push(pitchName(item.before.pitch) + ' moved ' + fmtPos(item.before.beat, beatsPerBar) + ' → ' + fmtPos(item.after.beat, beatsPerBar));
  for (const item of diff.velocity.slice(0, 3)) detail.push(pitchName(item.before.pitch) + ' at ' + fmtPos(item.before.beat, beatsPerBar) + ' velocity ' + item.before.vel + ' → ' + item.after.vel);
  for (const note of diff.added.slice(0, 3)) detail.push('new ' + pitchName(note.pitch) + ' at ' + fmtPos(note.beat, beatsPerBar));
  for (const note of diff.removed.slice(0, 3)) detail.push('removed ' + pitchName(note.pitch) + ' at ' + fmtPos(note.beat, beatsPerBar));
  const single = diff.transposed.length + diff.moved.length + diff.velocity.length + diff.resized.length + diff.added.length + diff.removed.length === 1 ? (diff.transposed[0] || diff.moved[0] || diff.velocity[0] || diff.resized[0]) : null;
  const values = single
    ? diff.transposed[0] ? [pitchName(single.before.pitch), pitchName(single.after.pitch)]
      : diff.moved[0] ? [fmtPos(single.before.beat, beatsPerBar), fmtPos(single.after.beat, beatsPerBar)]
        : diff.velocity[0] ? ['velocity ' + single.before.vel, String(single.after.vel)]
          : [single.before.dur + ' beats', single.after.dur + ' beats']
    : null;
  const firstBar = span ? barOf(span.firstBeat, beatsPerBar).bar : null;
  const lastBar = span ? barOf(Math.max(span.firstBeat, span.lastBeat - 1e-6), beatsPerBar).bar : null;
  return {
    title: notesTitle(diff, track),
    label: single ? track + ' note · ' + noteWhere(single.before.beat, beatsPerBar) : track + ' notes' + (span ? ' · ' + (firstBar === lastBar ? 'bar ' + firstBar : 'bars ' + firstBar + '–' + lastBar) : ''),
    before: values ? values[0] : count(diff.beforeCount, 'note'),
    after: values ? values[1] : count(diff.afterCount, 'note'),
    summary: values ? null : parts.join(', '),
    note: parts.join(', '),
    bars: values ? null : where,
    detail: values ? [] : detail,
    target: span ? { kind: 'notes', track, beats: [span.firstBeat, span.lastBeat], pitches: [span.low, span.high], small: span.lastBeat - span.firstBeat <= beatsPerBar && span.high - span.low <= 12 } : { kind: 'notes', track },
  };
}

const INTERVALS = { 1: 'a half step', 2: 'a whole step', 3: 'a minor third', 4: 'a major third', 5: 'a fourth', 6: 'a tritone', 7: 'a fifth', 8: 'a minor sixth', 9: 'a major sixth', 10: 'a minor seventh', 11: 'a major seventh', 12: 'an octave', 24: 'two octaves' };
const LENGTHS = { 0.25: 'a sixteenth', 0.5: 'an eighth', 1: 'a beat', 2: 'two beats' };
const words = (n) => (n === 1 ? 'one' : String(n));

export function intervalName(semitones) {
  const size = Math.abs(semitones);
  return INTERVALS[size] || size + ' semitones';
}

function noteWhere(beat, beatsPerBar) {
  const { bar, beat: within } = barOf(beat, beatsPerBar);
  return 'bar ' + bar + ', beat ' + (Number.isInteger(within) ? within : within.toFixed(2).replace(/0+$/, ''));
}

// The title tells what happened to the notes in musical words, only from the diff itself.
function notesTitle(diff, track) {
  const edits = diff.transposed.length + diff.moved.length + diff.velocity.length + diff.resized.length + diff.added.length + diff.removed.length;
  if (!edits) return null;
  const n = (count) => words(count) + ' ' + track + ' note' + (count === 1 ? '' : 's');
  if (diff.transposed.length === edits) {
    const steps = new Set(diff.transposed.map((item) => item.after.pitch - item.before.pitch));
    const up = diff.transposed.every((item) => item.after.pitch > item.before.pitch);
    const down = diff.transposed.every((item) => item.after.pitch < item.before.pitch);
    const verb = up ? 'Raised ' : down ? 'Lowered ' : 'Changed the pitch of ';
    return verb + n(edits) + (steps.size === 1 ? ' ' + intervalName([...steps][0]) : '');
  }
  if (diff.moved.length === edits) {
    const shifts = new Set(diff.moved.map((item) => item.after.beat - item.before.beat));
    const shift = shifts.size === 1 ? [...shifts][0] : null;
    const later = diff.moved.every((item) => item.after.beat > item.before.beat);
    const earlier = diff.moved.every((item) => item.after.beat < item.before.beat);
    return 'Moved ' + n(edits) + (shift !== null && LENGTHS[Math.abs(shift)] ? ' ' + LENGTHS[Math.abs(shift)] : '') + (later ? ' later' : earlier ? ' earlier' : '');
  }
  if (diff.velocity.length === edits) {
    const softer = diff.velocity.every((item) => item.after.vel < item.before.vel);
    const harder = diff.velocity.every((item) => item.after.vel > item.before.vel);
    return (softer ? 'Played ' + n(edits) + ' softer' : harder ? 'Played ' + n(edits) + ' harder' : 'Changed how hard ' + n(edits) + ' play');
  }
  if (diff.resized.length === edits) return (diff.resized.every((item) => item.after.dur < item.before.dur) ? 'Shortened ' : diff.resized.every((item) => item.after.dur > item.before.dur) ? 'Lengthened ' : 'Changed the length of ') + n(edits);
  if (diff.added.length === edits) return 'Added ' + n(edits);
  if (diff.removed.length === edits) return 'Removed ' + n(edits);
  return 'Changed ' + n(edits);
}

export function fmtPos(beat, beatsPerBar = 4) {
  const { bar, beat: within } = barOf(beat, beatsPerBar);
  return bar + '.' + (Number.isInteger(within) ? within : within.toFixed(2).replace(/0+$/, ''));
}

const GENERAL = {
  fader: 'A fader sets how loud a track sits in the mix. Lowering it lets the other parts come forward; raising it brings this part forward.',
  pan: 'Pan places a track between the left and right speakers, which gives parts their own space.',
  mute: 'Mute silences a track without changing any of its settings.',
  solo: 'Solo plays only the soloed tracks, which helps to hear one part in detail.',
  send: 'A send copies part of a track to a shared effect bus (a return). The return adds the effect, such as reverb, to everything sent to it.',
  return: 'A return bus holds a shared effect. Its level sets how much of that effect you hear in the mix.',
  inserts: 'Insert effects process the whole track signal in order, top to bottom.',
  instrument: 'The instrument decides which sound plays the notes of this track.',
  automation: 'Automation changes a setting over time, so a part can rise, fall or move during the song.',
  notes: 'These are the notes the track plays. Their position, pitch, length and velocity shape the part.',
  master: 'The master processes the whole mix after all tracks are combined.',
  sections: 'Sections name parts of the song, such as verse and chorus, so the arrangement is easier to read.',
  loop: 'The loop region repeats a span of bars during playback, so you can listen to it closely.',
  song: 'Song settings such as tempo and key apply to every track.',
  track: 'Tracks hold one part each.',
  clips: 'Clips place audio material on the track’s timeline.',
  lock: 'A locked track cannot be changed until it is unlocked.',
  transport: 'The transport plays, stops and positions playback.',
  render: 'A render prints the song to audio files so the mix can be heard exactly as the engine plays it.',
  compare: 'Compare lets you listen to versions side by side without restoring them.',
  history: 'History steps move the song between saved states.',
  read: 'Reading looks at the session without changing it.',
  setup: 'This changes how Studio runs, not the song.',
  generate: 'Generation asks a model to produce new material for a track.',
};

function listenFor(change, target) {
  if (!target) return null;
  if (target.kind === 'fader' && change.direction) return change.direction < 0 ? 'Listen for ' + target.track + ' sitting further back against the other tracks.' : 'Listen for ' + target.track + ' coming forward in the mix.';
  if (target.kind === 'pan') return 'Listen for where ' + target.track + ' sits between the speakers.';
  if (target.kind === 'send') return 'Live mix does not play returns: hear the ' + target.bus + ' on ' + target.track + ' with Engine master after a render.';
  if (target.kind === 'return') return 'Listen for how much ' + target.bus + ' surrounds everything sent to it.';
  if (target.kind === 'automation') return 'Listen to ' + target.track + (change.bars ? ' across ' + change.bars : '') + ' as the setting moves.';
  if (target.kind === 'inserts') return 'Listen for the change in ' + target.track + '’s tone or dynamics.';
  if (target.kind === 'master') return 'Listen to the whole mix, especially the loudest passages.';
  if (target.kind === 'mute' || target.kind === 'solo') return 'Listen for which parts are playing now.';
  return null;
}

function transportStep(args, result) {
  const action = typeof args.action === 'string' ? args.action : '';
  switch (action) {
    case 'play': return { title: 'Started playback', target: { kind: 'transport', control: 'play' } };
    case 'pause': return { title: 'Paused playback', target: { kind: 'transport', control: 'play' } };
    case 'stop': return { title: 'Stopped playback', target: { kind: 'transport', control: 'stop' } };
    case 'seek': return { title: 'Moved the playhead to ' + (finite(args.seconds) ? args.seconds.toFixed(1) + ' s' : 'a new position'), target: { kind: 'transport', control: 'position' } };
    case 'loop': return { title: (args.loop ? 'Turned the loop on' : 'Turned the loop off'), target: { kind: 'transport', control: 'loop' } };
    case 'mode': return { title: 'Switched listening to ' + (args.mode === 'master' ? 'the engine master' : 'the live mix'), target: { kind: 'transport', control: 'mode' } };
    case 'ab': return { title: args.tag ? 'Compared with render ' + args.tag : 'Stopped comparing renders', target: { kind: 'transport', control: 'compare' } };
    case 'flush': return { title: 'Saved pending note edits', target: null };
    case 'select': {
      if (typeof args.track === 'string') return { title: 'Selected ' + args.track, target: { kind: 'track', track: args.track } };
      if (typeof args.view === 'string') return { title: 'Showed the ' + args.view, target: { kind: 'view', view: args.view } };
      if (typeof args.pane === 'string') return { title: 'Opened the ' + args.pane + ' pane', target: { kind: 'pane', pane: args.pane } };
      if (typeof args.tag === 'string') return { title: 'Loaded render ' + args.tag, target: { kind: 'render', tag: args.tag } };
      return { title: 'Changed the selection', target: null };
    }
    case 'status': return { title: 'Checked the transport', target: null };
    default: return { title: 'Used the transport' + (action ? ' (' + action + ')' : ''), target: null };
  }
}

function argText(args, key) {
  const value = args?.[key];
  return typeof value === 'string' ? value : '';
}

function titleFor(step, info, args) {
  const track = argText(args, 'track');
  if (step.action === 'tools.try') return 'Tried proposals at equal loudness';
  if (step.action === 'tools.suggest') return 'Asked for suggestions from measurements';
  if (step.readOnly) return 'Read ' + (info?.label || 'the session') + (track ? ' for ' + track : '');
  if (step.action === 'transport') return transportStep(args, step.result).title;
  if (step.action === 'compare') return 'Version compare: ' + (argText(args, 'action') || 'update');
  if (step.action === 'render') {
    const first = args?.bars !== undefined ? Number([].concat(args.bars)[0]) : args?.start_bar !== undefined ? Number(args.start_bar) + 1 : undefined;
    return 'Rendered ' + (argText(args, 'tag') || 'the song') + (first === undefined ? '' : ' from bar ' + first);
  }
  if (step.action === 'command') return 'Ran native operation ' + (argText(args, 'operation') || '');
  if (step.action === 'midi.ops') return 'Applied ' + (argText(args, 'op') || 'a note operation') + (track ? ' to ' + track : '');
  return (info?.label || 'Ran ' + (step.route || step.tool || step.action)) + (track && !/ track$/.test(info?.label || '') ? ' · ' + track : '');
}

export function leadTitle(changes, step) {
  if (step.readOnly || !changes.length || ['undo', 'redo', 'history.take-back', 'snapshot.restore', 'versions.restore', 'command'].includes(step.action)) return null;
  const lead = changes[0];
  const t = lead.target || {};
  const more = changes.length > 1 ? ' and ' + (changes.length - 1) + ' more' : '';
  if (t.kind === 'fader' && lead.delta) return (lead.direction < 0 ? 'Lowered ' : 'Raised ') + t.track + ' by ' + lead.delta.replace(/^[+−]/, '') + more;
  if (t.kind === 'pan') return 'Panned ' + t.track + ' to ' + lead.after + more;
  if (t.kind === 'mute' || t.kind === 'solo') return (lead.after === 'on' ? (t.kind === 'mute' ? 'Muted ' : 'Soloed ') : (t.kind === 'mute' ? 'Unmuted ' : 'Unsoloed ')) + t.track + more;
  if (t.kind === 'send') return lead.before === 'off' ? 'Sent ' + t.track + ' to ' + t.bus + more : lead.after === 'off' ? 'Removed ' + t.track + '’s send to ' + t.bus + more : 'Changed ' + t.track + '’s send to ' + t.bus + more;
  if (t.kind === 'return') return 'Changed the ' + t.bus + ' return level' + more;
  if (t.kind === 'notes' && lead.title) return lead.title + more;
  if (t.kind === 'notes' && lead.note) return lead.note.charAt(0).toUpperCase() + lead.note.slice(1) + ' in ' + t.track + more;
  if (t.kind === 'automation' && lead.gain) return gainLaneTitle(t.track, lead.gain) + more;
  if (t.kind === 'automation' && lead.shape && lead.bars) {
    const at = fmtDb(lead.shape.db);
    if (lead.shape.kind === 'dip') return 'Dipped ' + t.track + ' to ' + at + ' in ' + lead.bars + more;
    if (lead.shape.kind === 'lift') return 'Lifted ' + t.track + ' to ' + at + ' in ' + lead.bars + more;
    return 'Faded ' + t.track + (lead.shape.kind === 'fade-down' ? ' down' : ' up') + ' to ' + at + ' over ' + lead.bars + more;
  }
  if (lead.tool) {
    if (lead.added) return lead.source ? 'Lowered ' + lead.owner + ' while ' + lead.source + ' plays' + more : 'Added ' + lead.tool + ' to ' + lead.owner + more;
    if (lead.removed) return 'Removed ' + lead.owner + '’s ' + lead.tool + more;
    return 'Set ' + lead.owner + ' ' + lead.tool + ' ' + lead.control + ' to ' + lead.after + more;
  }
  if (t.kind === 'automation') return 'Changed ' + lead.label + more;
  if (t.kind === 'inserts') return 'Changed ' + t.track + '’s effects' + more;
  if (t.kind === 'instrument') return 'Changed ' + t.track + '’s instrument to ' + lead.after + more;
  if (t.kind === 'master') return 'Changed ' + lead.label.charAt(0).toLowerCase() + lead.label.slice(1) + more;
  return null;
}

const SONG_FAMILIES = new Set(['mix', 'fx', 'notes', 'automation', 'master', 'project', 'track', 'clips']);

function blank(key) {
  return { key, events: [], firstSeq: Infinity, lastSeq: 0, songId: null, at: null, surface: null, sources: new Set(), intent: null, changes: [], notes: {}, job: null, ok: null, phase: 'started', error: null, args: {}, result: {}, readOnly: false, action: null, route: null, tool: null, concurrent: false, backfill: false };
}

function absorb(step, event) {
  step.events.push(event.seq);
  step.firstSeq = Math.min(step.firstSeq, event.seq);
  step.lastSeq = Math.max(step.lastSeq, event.seq);
  step.at = step.at || event.entryAt || event.at;
  step.songId = step.songId || event.songId || null;
  step.sources.add(event.source);
  if (event.backfill) step.backfill = true;
  if (event.intent && !step.intent) step.intent = event.intent;
  if (event.kind === 'job') {
    step.job = { id: event.jobId, kind: event.jobKind, status: event.jobStatus, summary: event.summary, error: event.error || null, partial: Boolean(event.result?.partial), tag: event.result?.tag };
    if (!step.action) {
      step.action = event.jobKind === 'render_song' ? 'render' : event.jobKind === 'generate' ? 'generate' : 'job';
      step.args = { tag: event.result?.tag, summary: event.summary };
      step.phase = 'finished';
      step.ok = true;
    }
    return;
  }
  if (event.kind === 'journal') {
    if (!step.action) {
      step.action = 'journal';
      step.journal = { kind: event.journalKind, target: event.target, text: event.text };
      step.phase = 'finished';
      step.ok = true;
    }
    if (event.changes) step.changes = event.changes;
    if (event.notes) step.notes = event.notes;
    return;
  }
  const preferStudio = event.source === 'studio' || !step.sources.has('studio') || step.sources.size === 1;
  if (event.source === 'mcp' && event.nested && step.sources.has('studio')) {
    step.surface = 'mcp';
    if (event.phase === 'finished' && !event.ok && step.ok !== false && step.phase !== 'finished') {
      step.ok = false;
      step.error = event.error || null;
      step.phase = 'finished';
    }
    return;
  }
  if (preferStudio) {
    if (event.source === 'studio' || !step.action || step.action === 'studio.action') {
      step.action = event.action;
      step.route = event.route || null;
      step.tool = event.tool || step.tool;
      step.readOnly = Boolean(event.readOnly);
      step.args = event.args || {};
    }
    step.surface = event.source === 'mcp' && event.nested ? 'mcp' : step.surface && step.surface !== 'connector' ? step.surface : event.surface || step.surface;
  }
  if (event.phase === 'finished') {
    step.phase = 'finished';
    step.ok = event.ok !== false;
    if (event.error) step.error = event.error;
    if (event.result) step.result = { ...step.result, ...event.result };
    if (event.changes) step.changes = event.changes;
    if (event.notes) step.notes = event.notes;
    if (event.concurrent) step.concurrent = true;
    if (event.durationMs !== undefined) step.durationMs = event.durationMs;
  }
}

function reverses(undo, step) {
  if ((!undo.rawChanges.length && !Object.keys(undo.rawNotes).length) || undo.rawChanges.length !== step.rawChanges.length || Object.keys(undo.rawNotes).length !== Object.keys(step.rawNotes).length) return false;
  const key = (change) => change.path.join('\u0000');
  const map = new Map(step.rawChanges.map((change) => [key(change), change]));
  return undo.rawChanges.every((change) => {
    const other = map.get(key(change));
    return other && JSON.stringify(other.before) === JSON.stringify(change.after) && JSON.stringify(other.after) === JSON.stringify(change.before);
  }) && Object.keys(undo.rawNotes).every((track) => step.rawNotes[track] && step.rawNotes[track].addedCount === undo.rawNotes[track].removedCount && step.rawNotes[track].removedCount === undo.rawNotes[track].addedCount);
}

// faders: each track's fader now. A gain lane is read against the fader as it stood after its own step,
// so later fader moves are walked back from the newest step to the oldest.
function fadersAfter(raws, faders) {
  const out = new Map();
  if (!faders || typeof faders !== 'object') return out;
  const now = { ...faders };
  for (const raw of [...raws].reverse()) {
    out.set(raw, { ...now });
    if (raw.ok === false) continue;
    for (const change of raw.changes) {
      const [root, id, field] = change.path || [];
      if (root !== 'tracks' || !id) continue;
      if (field === 'gain_db') now[id] = change.before;
      else if (field === undefined) now[id] = change.before?.gain_db;
    }
  }
  return out;
}

export function buildSteps(events, { beatsPerBar = 4, groupGapMs = 2000, faders = null } = {}) {
  const seen = new Set();
  const ordered = [...events].filter((event) => event && Number.isInteger(event.seq) && !seen.has(event.seq) && seen.add(event.seq)).sort((a, b) => a.seq - b.seq);
  const byKey = new Map();
  const byJob = new Map();
  for (const event of ordered) {
    let key = event.txn || 'seq:' + event.seq;
    if (event.kind === 'job' && byJob.has(event.jobId)) key = byJob.get(event.jobId);
    if (!byKey.has(key)) byKey.set(key, blank(key));
    const step = byKey.get(key);
    absorb(step, event);
    if (step.result?.job?.id) byJob.set(step.result.job.id, key);
    if (event.kind === 'job' && !byJob.has(event.jobId)) byJob.set(event.jobId, key);
  }
  const raws = [...byKey.values()].sort((a, b) => a.firstSeq - b.firstSeq);
  const atStep = fadersAfter(raws, faders);
  const steps = raws.map((raw) => finish(raw, beatsPerBar, atStep.get(raw)));
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!['undo', 'redo'].includes(step.action) || step.outcome !== 'applied') continue;
    for (let j = i - 1; j >= 0; j--) {
      const earlier = steps[j];
      // A render or an export changes nothing an Undo could take back, so it does not stand in the way. Neither
      // does an earlier Undo: a second one takes back the change before the one the first took.
      if (earlier.songId !== step.songId || earlier.readOnly || earlier.outcome !== 'applied' || earlier.undoneBy || (step.action === 'undo' && earlier.action === 'undo') || (!earlier.rawChanges.length && !Object.keys(earlier.rawNotes).length)) continue;
      if (reverses(step, earlier)) {
        earlier.undoneBy = step.key;
        step.undoes = earlier.key;
      }
      break;
    }
  }
  let group = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const previous = steps[i - 1];
    const gap = previous ? Date.parse(step.at) - Date.parse(previous.lastAt || previous.at) : Infinity;
    if (previous && !step.backfill && !previous.backfill && previous.songId === step.songId && gap >= 0 && gap <= groupGapMs) {
      if (!group) {
        group = previous.key;
        previous.group = group;
      }
      step.group = group;
    } else group = null;
  }
  const sizes = new Map();
  for (const step of steps) if (step.group) sizes.set(step.group, (sizes.get(step.group) || 0) + 1);
  for (const step of steps) if (step.group) step.groupSize = sizes.get(step.group);
  return steps;
}

const HISTORY_OPERATIONS = { 'project.undo': 'undo', 'project.redo': 'redo' };

function finish(raw, beatsPerBar, faders) {
  if (raw.action === 'command') raw.action = HISTORY_OPERATIONS[raw.args?.operation] || raw.action;
  const info = raw.action === 'journal' ? null : ACTIONS[raw.action] || (raw.tool ? toolInfo(raw.tool) : null);
  const step = {
    key: raw.key, seq: raw.firstSeq, lastSeq: raw.lastSeq, at: raw.at, songId: raw.songId, action: raw.action, route: raw.route, tool: raw.tool,
    surface: raw.surface || (raw.sources.has('mcp') ? 'mcp' : raw.sources.has('journal') ? 'journal' : raw.sources.has('job') ? 'job' : 'connector'),
    sources: [...raw.sources].sort(), readOnly: raw.readOnly, family: raw.action === 'journal' ? 'unknown' : info?.family || 'unknown', backfill: raw.backfill,
    concurrent: raw.concurrent, error: raw.error, job: raw.job, durationMs: raw.durationMs, args: raw.args, result: raw.result,
  };
  const changes = raw.changes.flatMap(lanesApart).flatMap((change) => describeChange(change, { beatsPerBar, faders }) || []);
  for (const [track, diff] of Object.entries(raw.notes || {})) changes.push(describeNotes(track, diff, beatsPerBar));
  step.changes = changes;
  step.rawChanges = raw.changes.filter((change) => !change.truncated);
  step.rawNotes = raw.notes || {};
  const targets = [];
  const push = (target) => {
    if (!target) return;
    const key = JSON.stringify(target);
    if (!targets.some((item) => JSON.stringify(item) === key)) targets.push(target);
  };
  for (const change of changes) push(change.target);
  const links = [];
  for (const change of changes) {
    if (!change.link) continue;
    push(change.link);
    links.push([targets.findIndex((item) => JSON.stringify(item) === JSON.stringify(change.target)), targets.findIndex((item) => JSON.stringify(item) === JSON.stringify(change.link))]);
  }
  if (step.action === 'transport') push(transportStep(raw.args, raw.result).target);
  if (step.action === 'compare') push({ kind: 'compare' });
  if (step.action === 'render' || step.action === 'export') push({ kind: 'render', tag: argText(raw.args, 'tag') || raw.job?.tag || '' });
  if (!changes.length && typeof raw.args?.track === 'string' && !step.readOnly && step.action !== 'transport') push({ kind: 'track', track: raw.args.track });
  if (!changes.length && raw.action === 'journal' && raw.journal?.target && /^(track_|midi_|abc_)/.test(raw.journal.kind || '')) push({ kind: 'track', track: raw.journal.target });
  step.targets = targets;
  step.links = links.filter(([a, b]) => a >= 0 && b >= 0);
  if (raw.phase !== 'finished') step.outcome = 'running';
  else if (raw.ok === false) step.outcome = 'failed';
  else if (raw.job && raw.job.status === 'running') step.outcome = 'running';
  else if (raw.job && ['failed', 'lost'].includes(raw.job.status)) step.outcome = 'failed';
  else if (raw.job?.partial || raw.result?.partial || raw.result?.failedParts > 0) step.outcome = 'partial';
  else if (step.readOnly) step.outcome = 'read';
  else if (!changes.length && SONG_FAMILIES.has(step.family) && !raw.backfill) step.outcome = 'no-change';
  else step.outcome = 'applied';
  if (step.outcome === 'failed' && !step.error && raw.job?.error) step.error = raw.job.error;
  if (raw.action === 'journal') step.title = raw.journal?.text || 'Changed the song';
  else step.title = leadTitle(changes, step) || titleFor(step, info, raw.args);
  if (step.outcome === 'failed') step.title = 'Tried: ' + step.title.charAt(0).toLowerCase() + step.title.slice(1);
  const lead = changes.find((change) => change.target) || null;
  step.what = step.outcome === 'running'
    ? 'The agent is still working on this step.'
    : step.outcome === 'no-change'
    ? 'Nothing changed. The song already had these values.'
    : step.outcome === 'failed'
      ? 'Studio refused it' + (step.error?.message ? ': ' + step.error.message : '.') + ' Nothing in the song changed' + (changes.length ? ' except what is listed.' : '.')
      : changes.length
        ? changes.slice(0, 3).map((change) => change.said ? change.label : change.summary ? change.label + ': ' + change.summary : change.label + ' ' + change.before + ' → ' + change.after + (change.delta ? ' (' + change.delta + ')' : '')).join('; ') + (changes.length > 3 ? '; and ' + (changes.length - 3) + ' more' : '')
        : step.readOnly ? 'Nothing changed. Reading leaves the song as it is.' : raw.job ? 'Background job ' + (raw.job.status || 'started') + (raw.job.tag ? ' for render ' + raw.job.tag : '') + '.' : 'Studio shows no visible change for this action.';
  // A kept proposal carries its measured reasons; a changed control carries the tool table's sentence.
  const reasons = Array.isArray(raw.result?.reasons) ? raw.result.reasons.slice(0, 4).join(' ') : '';
  const explained = Array.isArray(raw.result?.explain) ? raw.result.explain.slice(0, 3).map((item) => item.tool + ' ' + item.control.toLowerCase() + ': ' + item.help).join(' ') : '';
  step.why = raw.intent ? { kind: 'agent', text: raw.intent } : reasons ? { kind: 'measured', text: reasons } : explained ? { kind: 'general', text: explained } : { kind: 'general', text: GENERAL[lead?.target?.kind] || GENERAL[targets[0]?.kind] || GENERAL[step.family] || 'Studio has no general explanation for this action yet.' };
  const hint = lead ? listenFor(lead, lead.target) : null;
  step.listen = hint && ['applied', 'partial'].includes(step.outcome) ? { kind: 'general', text: hint } : null;
  const send = changes.find((change) => change.target?.kind === 'send' && change.link);
  step.related = send ? 'The ' + send.target.bus + ' return receives this send. Its own level did not change.' : null;
  step.visual = targets.length > 0;
  step.lastAt = raw.at;
  return step;
}

export const GAPS = [
  'Learn Mode records only while it is on and Studio is open. Agent work done with Studio closed appears later as journal lines, without values.',
  'Read-only calls are listed without their results.',
  'Only song.json and MIDI files are compared. Audio files, stems and renders show job status and tag, not their content.',
  'Native operations (command) and unknown actions show only the song.json and MIDI changes they made.',
  'The agent’s reason appears only when the agent sends one with why. Otherwise the explanation is general and labelled as such.',
  'When the person and the agent edit the same song at the same moment, the step is marked as overlapping because the change cannot be attributed with certainty.',
  'Generation jobs are journalled by Studio as the person’s actions; Learn Mode shows them through the job that started them.',
];

export function coverage(catalog = []) {
  const rows = [];
  for (const entry of catalog) {
    const info = ACTIONS[entry.name];
    rows.push({ surface: 'Studio API · MCP studio_action · CLI session', name: entry.name, family: info?.family || 'unknown', readOnly: info ? info.readOnly({ action: 'status' }) && info.readOnly({}) : false, known: Boolean(info) });
  }
  for (const [name, info] of Object.entries(TOOLS)) rows.push({ surface: 'MCP tool', name, family: info.family, readOnly: info.readOnly({}), known: true, nested: Boolean(info.nested) });
  return rows;
}

const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2028-\u202f\u205f-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|\udb40[\udc00-\udcff]/g;
const SECRETS = [
  /\b(?:bearer|basic|token|api[_-]?key|secret|password|passwd|pwd|auth(?:orization)?)\b\s*[:=]?\s*\S+/gi,
  /\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[abpr]|AKIA|AIza)[A-Za-z0-9_\-]{8,}/g,
  /\b[0-9a-f]{32,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:home|Users|root|var|tmp|mnt|etc|opt)\/)[^\s"'<>|]*/g,
  /\bhttps?:\/\/\S+/gi,
];

// Agent-stated intent is untrusted text: it is shown as the agent's words, never as a fact, and never changes an action.
export function cleanIntent(value, max = 280) {
  if (typeof value !== 'string') return '';
  let text = value.normalize('NFC').replace(HIDDEN, ' ');
  for (const pattern of SECRETS) text = text.replace(pattern, '[withheld]');
  text = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join('').trimEnd() + '…' : text;
}
