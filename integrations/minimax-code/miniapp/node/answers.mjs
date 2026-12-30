// What a connected agent reads back. Studio's own routes answer in full; the connector shortens what
// would fill an agent's context, and args.detail true returns the full answer. Bar numbers count from 1,
// as Studio shows them.

export const LIMIT = 8000;
export const wantsDetail = (args) => args?.detail === true || args?.detail === 'true' || args?.detail === 'full';

const TOOL_ACTIONS = {
  studio_jobs: 'get.jobs', studio_snapshot: 'snapshot', studio_journal: 'get.journal', studio_undo: 'undo', studio_redo: 'redo',
  studio_song: 'get.song', studio_sections: 'song.sections', studio_get_automation: 'get.track.automation', studio_set_automation: 'track.automation',
};
export const actionName = (tool, args) => (tool === 'studio_action' ? args?.action : TOOL_ACTIONS[tool]);

const size = (value) => JSON.stringify(value).length;
const barsOf = (start, end) => [Math.floor(start) + 1, Math.ceil(end)];
const without = (value, ...keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
const only = (value, keys) => Object.fromEntries(keys.filter((key) => value[key] !== undefined && value[key] !== null).map((key) => [key, value[key]]));

// [position from 0, value] as {bar, beat, value}.
function barPoints(points, beats) {
  if (!Array.isArray(points)) return points;
  return points.map((point) => {
    if (!Array.isArray(point)) return point;
    const bar = Math.floor(point[0] + 1e-9);
    return { bar: bar + 1, beat: Math.round(((point[0] - bar) * beats + 1) * 10000) / 10000, value: point[1] };
  });
}

function barLanes(automation, beats) {
  if (!automation) return automation;
  const out = { ...automation };
  for (const name of ['gain_db', 'pan']) if (out[name]) out[name] = barPoints(out[name], beats);
  if (out.sends) out.sends = Object.fromEntries(Object.entries(out.sends).map(([bus, lane]) => [bus, barPoints(lane, beats)]));
  if (out.fx) out.fx = out.fx.map((lane) => ({ ...lane, points: barPoints(lane.points, beats) }));
  return out;
}

const spanned = (points) => {
  const bars = points.map((point) => point[0]);
  return points.length + ' points, bars ' + (Math.floor(Math.min(...bars)) + 1) + ' to ' + (Math.floor(Math.max(...bars)) + 1);
};

function laneSummary(automation) {
  const out = {};
  for (const name of ['gain_db', 'pan']) if (automation[name]?.length) out[name] = spanned(automation[name]);
  for (const [bus, lane] of Object.entries(automation.sends || {})) if (lane.length) out['send:' + bus] = spanned(lane);
  for (const lane of automation.fx || []) if (lane.points?.length) out[(lane.tool ?? 'stage ' + lane.stage) + ' ' + lane.param] = spanned(lane.points);
  return out;
}

function briefStage(stage) {
  if (typeof stage !== 'object' || !stage) return stage;
  return { ...only(stage, ['id', 'fx', 'mix', 'key', 'link']), ...(stage.bypass ? { bypass: true } : {}), ...(Object.keys(stage.params || {}).length ? { params: stage.params } : {}) };
}

function briefChannel(channel) {
  const { fx, chain, automation, sends, clips, pan, mute, solo, locked, ...rest } = channel;
  const stages = fx ?? chain;
  const lanes = automation ? laneSummary(automation) : {};
  return {
    ...rest,
    ...(pan ? { pan } : {}), ...(mute ? { mute } : {}), ...(solo ? { solo } : {}), ...(locked ? { locked } : {}),
    ...(Array.isArray(stages) ? (stages.length ? { fx: stages.map(briefStage) } : {}) : stages ? { fx: stages } : {}),
    ...(Object.keys(lanes).length ? { automation: lanes } : {}),
    ...(sends && Object.keys(sends).length ? { sends } : {}),
    ...(clips?.length ? { clips: clips.length } : {}),
  };
}

function toolsAnswer(data, args) {
  const kind = args?.kind;
  const target = args?.target;
  const { standard, tools, channels, song, ops, ...rest } = data;
  const beats = song?.time_signature?.[0] || 4;
  const out = {
    detail: 'short',
    more: "args.kind (such as paw:eq) gives that tool's controls with ranges, units, defaults and help, and when another tool fits better; args.target gives one channel in full; args.detail true gives everything.",
    ...rest,
    // The first sentence says what a tool is for; the whole line for every tool would crowd out the channels.
    tools: kind ? tools : tools.map((tool) => ({ kind: tool.kind, about: String(tool.about).split(/(?<=\.)\s/)[0] })),
    ...(kind ? { standard } : { ops }),
  };
  if (song) out.song = { ...song, sections: (song.sections || []).map((item) => ({ name: item.name || item.id, bars: barsOf(item.start_bar, item.end_bar) })) };
  if (!channels) return out;
  out.channels = Object.fromEntries(Object.entries(channels).map(([name, channel]) =>
    [name, target ? { ...channel, automation: barLanes(channel.automation, beats) } : briefChannel(channel)]));
  if (target) return out;
  // A full mix can still be too long: name the tools first, then keep only what an edit needs.
  const squeeze = [
    (channel) => (channel.fx && Array.isArray(channel.fx) ? { ...channel, fx: channel.fx.map((stage) => [stage.id, stage.fx, stage.bypass ? 'bypassed' : ''].filter(Boolean).join(' ')) } : channel),
    (channel) => only(channel, ['base', 'gain_db', 'locked', 'fx']),
    (channel) => only(channel, ['base', 'locked']),
  ];
  for (const step of squeeze) {
    if (size(out) <= LIMIT) break;
    out.channels = Object.fromEntries(Object.entries(out.channels).map(([name, channel]) => [name, step(channel)]));
  }
  return out;
}

const RECEIPT = ['seconds', 'master_wav', 'master_flac', 'master_peak_dbfs', 'master_true_peak_dbtp', 'partial', 'track_errors', 'loudness'];

function briefJob(job) {
  const out = only(job, ['id', 'kind', 'songId', 'summary', 'status', 'tag', 'range', 'progress', 'error', 'verdict']);
  const receipt = job.result?.receipt;
  if (receipt && typeof receipt === 'object') out.result = { ...only(job.result, ['tag']), receipt: only(receipt, RECEIPT) };
  else if (job.result && size(job.result) <= 600) out.result = job.result;
  return out;
}

function jobsAnswer(data, args) {
  if (args?.jobId) {
    const jobs = data.jobs.filter((job) => job.id === args.jobId);
    return jobs.length ? { ...data, jobs } : { ...data, jobs, note: 'There is no job ' + args.jobId + '.' };
  }
  const jobs = data.jobs.filter((job, index) => index < 8 || job.status === 'running').map(briefJob);
  const out = { ...data, jobs };
  while (size(out) > LIMIT - 200 && jobs.length > 1) jobs.pop();
  return { ...out, older: data.jobs.length - jobs.length, more: 'jobId gives one job with its full receipt.' };
}

const concerns = (entry, channel) => String(entry.target || '').split(', ').some((item) => item === channel || 'track:' + item === channel)
  || Object.hasOwn(entry.reasons || {}, channel);

function journalAnswer(data, args) {
  const asked = args?.track ? String(args.track) : '';
  const channel = !asked || asked === 'master' || asked.includes(':') ? asked : 'track:' + asked;
  const all = channel ? data.entries.filter((entry) => concerns(entry, channel)) : data.entries;
  const entries = all.slice(-30).map((entry) => {
    const reasons = channel && entry.reasons ? only(entry.reasons, [channel, 'every track']) : entry.reasons;
    return {
      ...only(entry, ['seq', 'at', 'actor', 'kind', 'target']),
      text: String(entry.text || '').slice(0, 240),
      ...(entry.after?.why ? { why: entry.after.why } : {}),
      ...(reasons && Object.keys(reasons).length ? { reasons } : {}),
    };
  });
  const out = { entries, ...only(data, ['next_undo']) };
  // Old reasons go before old entries do.
  for (const entry of entries) {
    if (size(out) <= LIMIT - 200) break;
    delete entry.reasons;
  }
  while (size(out) > LIMIT - 200 && entries.length > 1) entries.shift();
  return { ...out, older: all.length - entries.length, more: 'track keeps only what concerns one channel; args.detail true gives every entry with the values before and after.' };
}

// Positions from 0 become bar numbers from 1. This holds for the full answer too: there is one numbering.
function numbered(action, data) {
  switch (action) {
    case 'tools.measure':
    case 'get.tools.measure':
    case 'tools.try':
    case 'tools.suggest': {
      const at = data.passage;
      const whole = at && Number.isInteger(at.start_bar) && Number.isInteger(at.end_bar);
      const { beats_per_bar: beats = 4, ...rest } = whole ? { ...data, passage: without(at, 'start_bar', 'end_bar') } : data;
      return Array.isArray(rest.ops) ? { ...rest, ops: rest.ops.map((op) => (op.op === 'automate' ? { ...op, points: barPoints(op.points, beats) } : op)) } : rest;
    }
    case 'get.track.automation':
    case 'track.automation': {
      const { beats_per_bar: beats = 4, ...rest } = data;
      if (rest.automation) return { ...rest, automation: barLanes(rest.automation, beats) };
      return rest.track ? { ...rest, track: { ...rest.track, automation: barLanes(rest.track.automation, beats) } } : rest;
    }
    case 'get.song':
      return { ...data, numbering: 'In the song file, start_bar, end_bar and automation points are positions from 0: 16 is the start of bar 17.' };
    case 'song.sections':
      return Array.isArray(data.sections)
        ? { ...data, sections: data.sections.map((item) => ({ ...without(item, 'start_bar', 'end_bar'), bars: barsOf(item.start_bar, item.end_bar) })) }
        : data;
    default:
      return data;
  }
}

// The full channels and sections of get.tools, in bar numbers.
function toolsInFull(data) {
  const beats = data.song?.time_signature?.[0] || 4;
  return {
    ...data,
    ...(data.song ? { song: { ...data.song, sections: (data.song.sections || []).map((item) => ({ ...without(item, 'start_bar', 'end_bar'), bars: barsOf(item.start_bar, item.end_bar) })) } } : {}),
    ...(data.channels ? { channels: Object.fromEntries(Object.entries(data.channels).map(([name, channel]) =>
      [name, channel.automation ? { ...channel, automation: barLanes(channel.automation, beats) } : channel])) } : {}),
  };
}

const written = (data) => ({ ...without(data, 'before', 'after'), ...(data.journal ? { journal: only(data.journal, ['seq', 'text']) } : {}) });

// The notes a check supports are the long part and need no decision.
function checkAnswer(data) {
  const notes = data.notes.filter((note) => note.verdict !== 'supported').map((note) => [note.note, note.beat, note.pitch, note.verdict]);
  const out = {
    ...without(data, 'notes'),
    proposals: data.proposals,
    not_supported: notes,
    columns: 'not_supported rows are [note index, beat, MIDI pitch, verdict]; every other judged note is supported.',
    more: 'args.detail true gives every note with its score.',
  };
  while (size(out) > LIMIT - 200 && notes.length > 1) notes.pop();
  const total = data.notes.length - data.counts.supported;
  if (notes.length < total) out.not_listed = total - notes.length;
  const proposals = [...data.proposals].sort((a, b) => b.confidence - a.confidence);
  while (size(out) > LIMIT - 200 && proposals.length > 1) {
    proposals.pop();
    out.proposals = proposals;
    out.proposals_not_listed = data.proposals.length - proposals.length;
  }
  return out;
}

// A quantize or transpose answers with what it changed, not with every note of the track.
const LISTED_CHANGES = 100;
function opsAnswer(data) {
  const { notes, changed, ...rest } = data;
  const listed = Object.fromEntries(Object.entries(changed).map(([key, rows]) => [key, rows.slice(0, LISTED_CHANGES)]));
  const left = Object.values(changed).reduce((sum, rows) => sum + Math.max(0, rows.length - LISTED_CHANGES), 0);
  return { ...rest, notes_total: notes.length, changed_count: changed.added.length, changed: listed, ...(left ? { not_listed: left } : {}) };
}

function cut(action, args, data) {
  switch (action) {
    case 'get.tools':
      return data.tools ? toolsAnswer(data, args) : data;
    case 'snapshot':
      return { ...without(data, 'peaks'), ...(Array.isArray(data.lanes) ? { lanes: data.lanes.map((lane) => without(lane, 'peaks')) } : {}) };
    case 'get.jobs':
      return Array.isArray(data.jobs) ? jobsAnswer(data, args) : data;
    case 'get.journal':
      return Array.isArray(data.entries) ? journalAnswer(data, args) : data;
    case 'undo':
    case 'redo':
    case 'history.take-back':
      return { ...data, ...(data.state ? { state: without(data.state, 'song') } : {}), ...(data.journal ? { journal: only(data.journal, ['seq', 'text']) } : {}) };
    case 'midi.ops':
      return Array.isArray(data.notes) && data.changed ? opsAnswer(data) : data;
    case 'midi.check':
      return Array.isArray(data.notes) ? checkAnswer(data) : data;
    case 'midi.check.apply':
    case 'tools.edit':
    case 'tools.keep':
    case 'tools.state':
    case 'tools.settings.apply':
      return written(data);
    default:
      return data;
  }
}

export function shorten(action, args, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const said = numbered(action, data);
  if (!wantsDetail(args)) return cut(action, args, said);
  return action === 'get.tools' ? toolsInFull(said) : said;
}
