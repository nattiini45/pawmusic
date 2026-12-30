// The follow view's own titles: what a change does, in everyday words, taken from the change itself.
// The person there only watches, so no mixing terms. Studio's editor and Learn Mode keep their own wording.
import { barOf } from './learn-steps.mjs';

// Names everyone reads as an instrument take "the" when something else gives way to them.
const INSTRUMENTS = new Set(['kick', 'snare', 'hat', 'hats', 'clap', 'claps', 'shaker', 'percussion', 'drum', 'drums', 'bass', 'sub', 'piano', 'keys', 'organ', 'guitar', 'guitars', 'pad', 'pads', 'strings', 'brass', 'voice', 'voices', 'vocal', 'vocals', 'backing', 'lead', 'arp', 'bells', 'riser', 'risers', 'choir', 'synth']);
const TOOL_WORDS = {
  EQ: ['tone shaping', (v) => v('gets', 'get') + ' tone shaping'],
  compressor: ['levelling', (v) => v('is', 'are') + ' evened out'],
  'multiband compressor': ['levelling', (v) => v('is', 'are') + ' evened out'],
  gate: ['noise cut', (v) => v('goes', 'go') + ' quiet between notes'],
  limiter: ['peak limit', (v) => v('has its', 'have their') + ' loudest moments held back'],
  trim: ['level trim', (v) => v('is', 'are') + ' set to a new volume'],
  'channel strip': ['sound shaping', (v) => v('sounds', 'sound') + ' different'],
  drive: ['grit', (v) => v('gets', 'get') + ' some grit'],
  reverb: ['reverb', (v) => v('gets', 'get') + ' reverb'],
  delay: ['echo', (v) => v('gets', 'get') + ' an echo'],
  room: ['room sound', (v) => v('is', 'are') + ' placed in a room'],
};

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const cap = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const plural = (name) => /s$/i.test(name) && !/(ss|us|is)$/i.test(name);
export const owns = (name) => name + (plural(name) ? '’' : '’s');
const known = (name) => name.toLowerCase().split(/\s+/).every((word) => INSTRUMENTS.has(word));
const the = (name) => (known(name) ? 'the ' + name.toLowerCase() : name);
export const list = (names) => (names.length < 2 ? names[0] || '' : names.slice(0, -1).join(', ') + ' and ' + names.at(-1));
const dbText = (value) => String(Math.round(Math.abs(value) * 10) / 10) + ' dB';
const bars = (first, last) => (first === last ? ' in bar ' + first : ' from bar ' + first + ' to ' + last);
const barLabel = (label) => {
  const found = /^bars? (\d+)(?:–(\d+))?$/.exec(label || '');
  return found ? bars(Number(found[1]), Number(found[2] || found[1])) : '';
};

// One thing a change does: who, what (agreeing with who), how much, and where in the song.
const says = (who, one, many = one, extra = {}) => ({ who, many: extra.many ?? plural(who), does: (more) => (more ? many : one), by: extra.by || '', at: extra.at || '' });
const sentence = (part) => cap(part.who) + ' ' + part.does(part.many) + (part.by ? ' by ' + part.by : '') + part.at;

/** A lane's level at a bar position: the first point holds before it and the last after it. */
export const laneAt = (points, fader, bar) => {
  if (!points?.length) return fader;
  if (bar <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i += 1) {
    if (bar <= points[i][0]) { const [a, x] = points[i - 1]; const [b, y] = points[i]; return b === a ? y : x + ((bar - a) / (b - a)) * (y - x); }
  }
  return points.at(-1)[1];
};

const points = (lane) => (Array.isArray(lane) ? lane : Array.isArray(lane?.points) ? lane.points : [])
  .map((point) => (Array.isArray(point) ? [Number(point[0]), Number(point[1])] : [Number(point?.bar), Number(point?.value)]))
  .filter((point) => point.every(Number.isFinite)).sort((a, b) => a[0] - b[0]);

// The track's volume curve before and after a step, from the change as it was recorded.
function laneChange(step, track) {
  for (const change of step.rawChanges || []) {
    const [root, id, field, lane] = change.path || [];
    if (root !== 'tracks' || id !== track) continue;
    if (field === 'automation' && lane === 'gain_db') return [change.before, change.after];
    if (field === 'automation' && lane === undefined) return [change.before?.gain_db, change.after?.gain_db];
    if (field === undefined) return [change.before?.automation?.gain_db, change.after?.automation?.gain_db];
  }
  return null;
}

// Where the new curve differs from the old one, and which way. A curve replaces the track's volume slider.
function laneWords(step, change) {
  const track = change.target.track;
  const found = laneChange(step, track);
  const was = points(found?.[0]);
  const now = points(found?.[1]);
  const fader = change.fader;
  const where = barLabel(change.bars);
  const moves = () => says(owns(track) + ' volume', 'changes', 'changes', { many: false, at: where });
  if (!found || (!finite(fader) && (!was.length || !now.length))) return moves();
  const at = [...new Set([...was, ...now].map((point) => point[0]))].sort((a, b) => a - b);
  if (!at.length) return moves();
  const stretches = [[-Infinity, at[0], [at[0] - 1]], ...at.slice(1).map((to, i) => [at[i], to, [0.25, 0.5, 0.75].map((part) => at[i] + part * (to - at[i]))]), [at.at(-1), Infinity, [at.at(-1) + 1]]];
  let from = null;
  let to = null;
  let up = false;
  let down = false;
  for (const [start, end, samples] of stretches) {
    for (const bar of samples) {
      const moved = laneAt(now, fader, bar) - laneAt(was, fader, bar);
      if (Math.abs(moved) <= 0.05) continue;
      if (moved > 0) up = true;
      else down = true;
      from ??= start;
      to = end;
    }
  }
  if (from === null) return says(track, 'sounds as loud as before', 'sound as loud as before');
  const first = Math.max(1, Math.floor(from) + 1);
  const span = from <= 0 && to === Infinity ? ' all the way through' : to === Infinity ? ' from bar ' + first + ' to the end' : from <= 0 ? ' from the start to bar ' + Math.max(1, Math.ceil(to)) : bars(first, Math.max(first, Math.ceil(to)));
  if (up && down) return says(track, 'gets louder and quieter', 'get louder and quieter', { at: span });
  return up ? says(track, 'gets louder', 'get louder', { at: span }) : says(track, 'gets quieter', 'get quieter', { at: span });
}

function noteWords(step, change, beatsPerBar) {
  const track = change.target.track;
  const diff = step.rawNotes?.[track];
  const v = (one, many, extra) => says(track, one, many, extra);
  if (!diff) return v('plays something new', 'play something new');
  const span = diff.span ? bars(barOf(diff.span.firstBeat, beatsPerBar).bar, barOf(Math.max(diff.span.firstBeat, diff.span.lastBeat - 1e-6), beatsPerBar).bar) : '';
  const at = { at: span };
  if (diff.beforeCount === 0 && diff.afterCount > 0) return v('gets notes to play', 'get notes to play', at);
  if (diff.afterCount === 0) return v('has no notes left', 'have no notes left');
  const kinds = ['added', 'removed', 'moved', 'transposed', 'velocity', 'resized'].filter((kind) => diff[kind + 'Count'] > 0);
  const only = kinds.length === 1 ? kinds[0] : '';
  const all = (test) => (diff[only] || []).length > 0 && diff[only].every(test);
  if (only === 'added') return v('plays more notes', 'play more notes', at);
  if (only === 'removed') return v('plays fewer notes', 'play fewer notes', at);
  if (only === 'transposed') {
    if (all((item) => item.after.pitch > item.before.pitch)) return v('plays higher', 'play higher', at);
    if (all((item) => item.after.pitch < item.before.pitch)) return v('plays lower', 'play lower', at);
  }
  if (only === 'moved') {
    if (all((item) => item.after.beat > item.before.beat)) return v('plays some notes later', 'play some notes later', at);
    if (all((item) => item.after.beat < item.before.beat)) return v('plays some notes earlier', 'play some notes earlier', at);
    return v('shifts some notes in time', 'shift some notes in time', at);
  }
  if (only === 'velocity') {
    if (all((item) => item.after.vel < item.before.vel)) return v('plays softer', 'play softer', at);
    if (all((item) => item.after.vel > item.before.vel)) return v('plays harder', 'play harder', at);
  }
  if (only === 'resized') {
    if (all((item) => item.after.dur > item.before.dur)) return v('holds notes longer', 'hold notes longer', at);
    if (all((item) => item.after.dur < item.before.dur)) return v('plays shorter notes', 'play shorter notes', at);
  }
  return v('plays something new', 'play something new', at);
}

const stageIn = (step, id) => {
  for (const change of step.rawChanges || []) {
    const found = Array.isArray(change.after) ? change.after.find((stage) => stage?.id === id) : null;
    if (found) return found;
  }
  return null;
};

function toolWords(step, change) {
  const master = change.target.kind === 'master';
  const owner = master ? 'the whole mix' : change.target.kind === 'return' ? 'the ' + change.owner + ' effect' : change.owner;
  const many = !master && change.target.kind !== 'return' && plural(change.owner);
  const [noun, adds] = TOOL_WORDS[change.tool] || ['sound shaping', (agree) => agree('sounds', 'sound') + ' different'];
  const stage = change.target.stage ? stageIn(step, change.target.stage) : null;
  const sources = stage?.key ? (stage.key.from || [stage.key]).map((item) => item.track || item.return).filter(Boolean) : [];
  const depth = Number(stage?.params?.range_db ?? stage?.params?.duck_db);
  if (change.removed) return says(owner, 'loses its ' + noun, 'lose their ' + noun, { many });
  if (sources.length && (change.added || depth > 0) && change.control !== 'bypass') {
    const to = list(sources.map(the));
    return says(owner, 'gives way to ' + to, 'give way to ' + to, { many, by: depth > 0 ? 'up to ' + dbText(depth) : '' });
  }
  if (change.added) return says(owner, adds((one) => one), adds((one, more) => more), { many });
  const whose = (master ? 'the whole mix’s' : owns(owner)) + ' ' + noun;
  if (change.control === 'bypass') return says(whose, change.after === 'on' ? 'is switched off' : 'is switched back on', undefined, { many: false });
  return says(whose, 'is adjusted', undefined, { many: false });
}

function masterWords(change) {
  const field = change.target.field;
  const { before, after } = change;
  const mix = (does) => says('the whole mix', does, does, { many: false });
  const number = (text) => Number(String(text).replace('−', '-').replace(/[^\d.+-]/g, ''));
  if (field === 'gain_db') {
    const moved = number(after) - number(before);
    return Number.isFinite(moved) && moved ? says('the whole mix', moved > 0 ? 'gets louder' : 'gets quieter', undefined, { many: false, by: dbText(moved) }) : mix('changes volume');
  }
  if (field === 'loudness_target_lufs') return mix(number(after) > number(before) ? 'is aimed louder' : 'is aimed quieter');
  if (field === 'ceiling_db' || field === 'true_peak_ceiling_dbtp') return mix('gets a new limit for its loudest moments');
  if (field === 'limiter') return mix(after === 'on' ? 'has its loudest moments held back' : 'no longer has its loudest moments held back');
  if (field === 'normalize') return mix(after === 'on' ? 'is brought up to full volume' : 'keeps the volume it was mixed at');
  if (field === 'tail_pad_s') return says('the ending', number(after) > number(before) ? 'rings out longer' : 'is cut shorter', undefined, { many: false });
  if (field === 'reference') return says('a reference song', after === 'set' ? 'is picked to compare with' : 'is taken away', undefined, { many: false });
  if (field === 'automation') return mix('changes over the course of the song');
  return mix('sounds different');
}

function trackWords(step, change) {
  const t = change.target;
  const track = t.track;
  const v = (one, many, extra) => says(track, one, many, extra);
  if (t.kind === 'pan') {
    const side = (text) => (text === 'C' ? 0 : (String(text).startsWith('L') ? -1 : 1) * Number(String(text).slice(1)));
    const was = side(change.before);
    const now = side(change.after);
    if (!now) return v('moves back to the middle', 'move back to the middle');
    const name = now < 0 ? 'left' : 'right';
    const way = was * now > 0 ? (Math.abs(now) > Math.abs(was) ? 'further ' + name : 'nearer the middle') : 'to the ' + name;
    return v('moves ' + way, 'move ' + way);
  }
  if (t.kind === 'mute') return change.after === 'on' ? v('goes silent', 'go silent') : v('comes back', 'come back');
  if (t.kind === 'solo') return change.after === 'on' ? v('plays on its own', 'play on their own') : v('no longer plays on its own', 'no longer play on their own');
  if (t.kind === 'send') {
    const effect = 'the ' + t.bus + ' effect';
    if (change.after === 'off') return v('no longer gets ' + effect, 'no longer get ' + effect);
    const amount = change.before === 'off' ? 'some of ' : String(change.delta || '').startsWith('+') ? 'more of ' : change.delta ? 'less of ' : 'a different amount of ';
    return v('gets ' + amount + effect, 'get ' + amount + effect);
  }
  if (t.kind === 'sends') return v('uses the shared effects differently', 'use the shared effects differently');
  if (t.kind === 'instrument') return v('gets a new sound', 'get a new sound');
  if (t.kind === 'clips') return says(owns(track) + ' recordings', 'change', 'change', { many: true });
  if (t.kind === 'lock') return change.after === 'locked' ? v('is locked against changes', 'are locked against changes') : v('can be changed again', 'can be changed again');
  if (change.removed) return v('leaves the song', 'leave the song');
  if (change.before === 'none' && String(change.after).startsWith('added')) return v('joins the song', 'join the song');
  return v('sounds different', 'sound different');
}

function songWords(change) {
  const field = change.target.field;
  const song = (does, at = '') => says('the song', does, does, { many: false, at });
  const count = (text) => Number(String(text).split(' ')[0]);
  if (field === 'bpm') return song(count(change.after) > count(change.before) ? 'gets faster' : 'gets slower', ', now ' + count(change.after) + ' beats a minute');
  if (field === 'bars') return song(count(change.after) > count(change.before) ? 'gets longer' : 'gets shorter', ', now ' + count(change.after) + ' bars');
  if (field === 'key') return song('moves to the key of ' + change.after);
  if (field === 'meter') return song('changes its beat to ' + change.after);
  if (field === 'name') return song('is renamed to ' + change.after);
  return song('changes');
}

function partOf(step, change, context) {
  const t = change.target;
  if (!t) return null;
  if (change.tool) return toolWords(step, change);
  if (t.kind === 'notes') return noteWords(step, change, context.beatsPerBar);
  if (t.kind === 'fader') {
    if (context.laned?.has(t.track)) return says(t.track, 'sounds the same, as a curve sets its volume', 'sound the same, as a curve sets their volume');
    if (!change.direction || !change.delta) return says(owns(t.track) + ' volume', 'changes', 'changes', { many: false });
    const by = String(change.delta).replace(/^[+−]/, '').replace(/\.0 dB$/, ' dB');
    return change.direction < 0 ? says(t.track, 'gets quieter', 'get quieter', { by }) : says(t.track, 'gets louder', 'get louder', { by });
  }
  if (t.kind === 'automation') {
    if (t.lane === 'gain_db') return laneWords(step, change);
    const at = barLabel(change.bars);
    if (t.lane === 'pan') return says(t.track, 'moves between left and right', 'move between left and right', { at });
    return says(owns(t.track) + ' sound', 'changes', 'changes', { many: false, at });
  }
  // A tool's curve over time carries no tool of its own, only the channel it sits on.
  if (/ automation$/.test(change.label) && t.field !== 'automation' && ['inserts', 'return', 'master'].includes(t.kind)) {
    const who = t.kind === 'master' ? 'the whole mix' : t.kind === 'return' ? 'the ' + t.bus + ' effect' : owns(t.track) + ' sound';
    return says(who, 'changes', 'changes', { many: false, at: barLabel(change.bars) });
  }
  if (t.kind === 'master') return masterWords(change);
  if (t.kind === 'return') {
    const effect = 'the ' + t.bus + ' effect';
    if (t.bus === undefined) return says('the shared effects', 'change', 'change', { many: true });
    if (change.delta) {
      const by = String(change.delta).replace(/^[+−]/, '').replace(/\.0 dB$/, ' dB');
      return says(effect, String(change.delta).startsWith('+') ? 'gets louder' : 'gets quieter', undefined, { many: false, by });
    }
    return says(effect, change.before === 'none' ? 'is added' : change.after === 'none' ? 'is removed' : 'sounds different', undefined, { many: false });
  }
  if (t.kind === 'sections') return says('the song’s sections', 'are marked differently', 'are marked differently', { many: true });
  if (t.kind === 'loop' && change.label === 'At the loop end') {
    return says('the repeat loop', change.after === 'Stop there' ? 'now stops at its end' : 'now rings over into its start', undefined, { many: false });
  }
  if (t.kind === 'loop') return says('the repeat loop', change.label === 'Loop' && change.after === 'on' ? 'is switched on' : change.label === 'Loop' && change.after === 'off' ? 'is switched off' : 'moves', undefined, { many: false });
  if (t.kind === 'song') return songWords(change);
  return t.track ? trackWords(step, change) : null;
}

/**
 * Several changes read as one sentence when they do the same thing to different parts. Returns null when
 * they do different things, for the caller to say so in its own way.
 */
export function together(pairs, context) {
  const parts = pairs.map(([step, change]) => partOf(step, change, context)).filter(Boolean);
  if (!parts.length) return null;
  const same = (part) => part.does(true) + '|' + part.at;
  if (parts.some((part) => same(part) !== same(parts[0]))) return null;
  const names = [...new Set(parts.map((part) => part.who))];
  const by = parts.every((part) => part.by === parts[0].by) ? parts[0].by : '';
  if (names.length === 1) return sentence({ ...parts[0], by });
  const who = names.length > 4 ? names.length + ' parts' : list(names.map((name, i) => (i && known(name) ? name.toLowerCase() : name)));
  return sentence({ ...parts[0], who, many: true, by });
}

const WHOLE = {
  render: 'A new mix of the song is ready',
  export: 'The song is saved as a sound file',
  generate: 'A new part is ready',
  snapshot: 'This version of the song is saved',
  'snapshot.restore': 'The song goes back to a saved version',
  'versions.restore': 'Parts go back to a saved version',
  recover: 'The song is rebuilt from its separate parts',
};

/** What one step did, in everyday words. `journal` is its journal line, for one made while Studio was closed. */
export function factOf(step, context, journal = null) {
  if (WHOLE[step.action]) return WHOLE[step.action];
  const made = step.changes.filter((change) => change.target);
  const one = () => {
    const whole = together(made.map((change) => [step, change]), context);
    const lead = whole ? null : made.map((change) => partOf(step, change, context)).find(Boolean);
    return whole || (lead ? sentence(lead) + ', and more' : 'The song changes');
  };
  const kind = journal?.kind || step.action;
  if (kind === 'undo') return made.length ? 'Took back a change: ' + one() : 'The last change is taken back';
  if (kind === 'redo') return made.length ? 'Put back a change: ' + one() : 'A change is put back';
  if (kind === 'take_back' || kind === 'history.take-back') return made.length ? 'Took back changes: ' + one() : 'Chosen changes are taken back';
  if (kind === 'snapshot_restore') return WHOLE['snapshot.restore'];
  if (made.length) return one();
  if (WHOLE[kind]) return WHOLE[kind];
  const track = step.targets.find((target) => target.track)?.track;
  if (/^(midi|abc)/.test(kind) && track) return cap(track) + ' ' + (plural(track) ? 'play' : 'plays') + ' something new';
  return track ? cap(track) + ' ' + (plural(track) ? 'change' : 'changes') : 'The song changes';
}

/** Which tracks had a volume curve once each step had been made, walked back from how the song is now. */
export function lanedAfter(steps, laned) {
  const now = new Set(laned || []);
  const out = new Map();
  for (const step of [...steps].reverse()) {
    out.set(step.key, new Set(now));
    for (const change of step.rawChanges || []) {
      const [root, id, field] = change.path || [];
      if (root !== 'tracks' || !id || (field !== undefined && field !== 'automation')) continue;
      const found = laneChange(step, id);
      if (found) now[points(found[0]).length ? 'add' : 'delete'](id);
    }
  }
  return out;
}

export function underWayWords(action, tracks) {
  if (action === 'render') return 'Making a new mix of the song';
  if (action === 'export') return 'Saving the song as a sound file';
  if (action === 'generate') return 'Making a new part';
  return tracks.length ? 'Working on ' + list(tracks) : 'Changing the song';
}

const LOOKING = {
  'get.measure': 'Measuring the sound', 'get.analyze': 'Measuring the sound', 'get.tools.measure': 'Measuring the sound', 'get.peaks': 'Measuring the sound', levels: 'Measuring the sound',
  'get.audio': 'Listening', 'get.take': 'Listening', compare: 'Comparing two versions', transport: 'Playing the song',
  'tools.try': 'Trying out a few ideas', 'tools.suggest': 'Looking for ideas', render: 'Making a new mix of the song',
  'get.midi': 'Looking at the notes', 'get.abc': 'Looking at the notes', 'midi.review': 'Looking at the notes',
  'midi.check': 'Checking the notes against the recording', 'midi.check.listen': 'Listening', 'get.midi.check.audio': 'Listening',
  'get.journal': 'Looking at what changed so far', 'get.history': 'Looking at what changed so far', 'get.snapshots': 'Looking at saved versions', 'get.versions.list': 'Looking at saved versions',
};

/** A read-only step while it runs. */
export const lookingWords = (action) => LOOKING[action] || 'Looking at the song';
