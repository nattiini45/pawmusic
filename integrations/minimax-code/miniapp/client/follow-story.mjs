// Turns what Studio recorded into what the follow view says: one card for now, and the account below it.
// Nothing here reads the page or the song, so it can be tested on its own.
import { buildSteps, cleanIntent } from './learn-steps.mjs';
import { factOf, laneAt, lanedAfter, list, lookingWords, together, underWayWords } from './follow-words.mjs';

export { laneAt };

const SAY_REACH_MS = 3 * 60 * 1000;
const NEXT_MS = 90 * 1000;
const DONE_MS = 10 * 60 * 1000;
// Steps that are worth a line although they leave song.json and the notes as they were.
const ALWAYS = new Set(['render', 'export', 'generate', 'snapshot', 'snapshot.restore', 'versions.restore', 'undo', 'redo', 'history.take-back', 'recover', 'journal']);
const LISTENING = new Set(['get.audio', 'get.take', 'tools.try', 'tools.suggest', 'compare', 'transport']);
const MEASURING = new Set(['get.measure', 'get.analyze', 'get.tools.measure', 'get.peaks', 'levels']);

// Changes to these are never heard, so there is nothing to play before and after.
const SILENT = new Set(['sections', 'lock']);
const audible = (changes) => changes.some((change) => !SILENT.has(change.target?.kind) && !(change.target?.kind === 'song' && ['name', 'key'].includes(change.target.field)));
const changedSong = (entry) => entry.changes.length > 0 || ['journal', 'undo', 'redo', 'history.take-back', 'snapshot.restore', 'versions.restore', 'recover'].includes(entry.action);

const time = (value) => Date.parse(value) || 0;
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const unique = (list) => [...new Set(list)];

/** Track ids named by an agent: a name, track:x, return:x or master, in any case. */
export function trackIdsFor(names, ids) {
  const byName = new Map(ids.map((id) => [id.toLowerCase(), id]));
  return unique((names || []).map((name) => byName.get(String(name).replace(/^track:/i, '').toLowerCase())).filter(Boolean));
}

function barsOfBeats(first, last, beatsPerBar) {
  const from = Math.floor(first / beatsPerBar) + 1;
  return [from, Math.max(from, Math.ceil(last / beatsPerBar - 1e-9))];
}

function stepTracks(step, ids) {
  const out = [];
  for (const target of step.targets) {
    if (target.kind === 'master' || target.kind === 'render' || target.kind === 'compare') continue;
    if (target.track && ids.includes(target.track)) out.push(target.track);
  }
  return unique(out);
}

function stepBars(step, beatsPerBar) {
  const ranges = [];
  for (const diff of Object.values(step.rawNotes)) {
    if (diff.span) ranges.push(barsOfBeats(diff.span.firstBeat, diff.span.lastBeat, beatsPerBar));
  }
  // A change to anything else reaches the whole track, so only note edits and lanes narrow the frame.
  for (const target of step.targets) {
    if (target.kind === 'automation' && Array.isArray(target.bars)) ranges.push([Math.floor(target.bars[0]), Math.max(Math.floor(target.bars[0]), Math.ceil(target.bars[1]) - 1)]);
  }
  if (!ranges.length || step.changes.some((change) => change.target && !['notes', 'automation'].includes(change.target.kind))) return null;
  return [Math.min(...ranges.map((r) => r[0])), Math.max(...ranges.map((r) => r[1]))];
}

// A gain lane's title already says its levels; a count of points would add nothing.
const worthALine = (change) => !(change.target?.kind === 'automation' && change.gain);

const valueLine = (change) => (!change.before && change.after ? change.label + ': ' + change.after : change.summary ? change.label + ': ' + change.summary : change.before === change.after ? change.label : change.label + ' ' + change.before + ' → ' + change.after);

function reason(step, say) {
  if (step.why?.kind === 'agent') return step.why.text;
  if (say) return say.why || say.doing;
  if (step.why?.kind === 'measured') return step.why.text;
  return '';
}

// Steps an announcement made for some other change does not explain: they need one of their own.
const OWN_REASON = new Set(['undo', 'redo', 'history.take-back', 'render', 'export', 'snapshot', 'snapshot.restore', 'versions.restore']);

function sayFor(says, step, ids, previous) {
  const at = time(step.at);
  let found = null;
  for (const say of says) {
    if (say.seq >= step.seq) break;
    found = say;
  }
  if (!found || at - time(found.at) > SAY_REACH_MS) return null;
  if (OWN_REASON.has(step.action) && previous && found.seq < previous.lastSeq) return null;
  const named = trackIdsFor(found.tracks, ids);
  const touched = stepTracks(step, ids);
  return !named.length || !touched.length || touched.some((id) => named.includes(id)) ? found : null;
}

// Names an engineer would want, kept with the details rather than in the title.
function details(step, journal) {
  const out = step.changes.filter(worthALine).map(valueLine);
  const tag = step.action === 'render' || step.action === 'export' ? step.job?.tag || step.args?.tag : null;
  if (tag && tag !== 'studio') out.push('Saved as ' + tag);
  if (!out.length && journal?.text) out.push(journal.text);
  return out;
}

// What the agent called its change, and the journal line of a change made while Studio was closed.
function wordsByStep(events) {
  const titles = new Map();
  const journals = new Map();
  for (const event of events) {
    const key = event.txn || 'seq:' + event.seq;
    const title = cleanIntent(event.title, 80);
    if (title && !titles.has(key)) titles.set(key, title);
    if (event.kind === 'journal') journals.set(key, { kind: event.journalKind, text: event.text });
  }
  return { titles, journals };
}

// An announcement titles one card: the first change made under it that the agent did not title itself.
function announced(shown, said, titles) {
  const holder = new Map();
  for (const [index, say] of said.entries()) {
    const step = shown[index];
    if (!say || titles.has(step.key)) continue;
    const held = holder.get(say);
    if (!held || (!held.changes.length && step.changes.length)) holder.set(say, step);
  }
  return new Map([...holder].map(([say, step]) => [step.key, say.doing]));
}

// others: the tracks that other steps under the same announcement changed themselves.
function entryOf(step, say, ids, beatsPerBar, states, others, { agent, fact, journal }) {
  const state = states.get(step.key) || {};
  const touched = stepTracks(step, ids);
  const named = say ? trackIdsFor(say.tracks, ids).filter((id) => touched.includes(id) || !others.has(id)) : [];
  // The agent's announcement often names both sides of a change, such as the kick a bass makes room for.
  const framed = touched.length && touched.every((id) => named.includes(id)) ? named : touched;
  // What a tool listens to is part of the change: the kick a bass is ducked under.
  const sources = step.changes.map((change) => change.source).filter((id) => ids.includes(id) && !framed.includes(id));
  const tracks = [...sources, ...framed];
  const lines = details(step, journal);
  const why = reason(step, say);
  return {
    key: step.key,
    seq: step.seq,
    lastSeq: step.lastSeq,
    at: step.at,
    action: step.action,
    // The agent's words name the card when it gave any; the fact is always taken from the change.
    title: agent || fact,
    said: Boolean(agent),
    fact,
    why: why === agent ? '' : why,
    values: lines.slice(0, 3),
    more: Math.max(0, lines.length - 3),
    changes: step.changes,
    step,
    say,
    tracks,
    bars: stepBars(step, beatsPerBar),
    before: audible(step.changes) ? state.before || null : null,
    after: audible(step.changes) ? state.after || null : null,
    partial: step.outcome === 'partial',
    taken: Boolean(step.undoneBy),
    undoes: step.undoes || null,
    count: 1,
  };
}

// Balance moves: levels, panning, mutes and what goes to the returns.
const BALANCE = new Set(['fader', 'pan', 'mute', 'solo', 'send', 'return']);
const balance = (entry) => entry.changes.length > 0 && entry.changes.every((change) => BALANCE.has(change.target?.kind));

// Quick changes that arrive together read as one line, with the state before the first and after the last.
function merge(entries, context) {
  const first = entries[0];
  const last = entries.at(-1);
  const changes = entries.flatMap((entry) => entry.changes);
  const tracks = unique(entries.flatMap((entry) => entry.tracks));
  const pairs = entries.flatMap((entry) => entry.changes.filter((change) => change.target).map((change) => [entry.step, change]));
  const fact = together(pairs, context) || entries.length + (entries.every(balance) ? ' small changes to the balance' : ' changes to the song');
  const agent = entries.find((entry) => entry.said)?.title || null;
  return {
    ...last,
    key: first.key,
    seq: first.seq,
    title: agent || fact,
    said: Boolean(agent),
    fact,
    why: unique(entries.map((entry) => entry.why).filter((why) => why && why !== agent)).join(' ') || (tracks.length ? 'On ' + list(tracks) + '.' : ''),
    values: changes.slice(0, 3).map(valueLine),
    more: Math.max(0, changes.length - 3),
    changes,
    tracks,
    bars: null,
    before: entries.find((entry) => entry.before)?.before || null,
    after: [...entries].reverse().find((entry) => entry.after)?.after || null,
    taken: entries.every((entry) => entry.taken),
    count: entries.length,
  };
}

function statesByStep(events) {
  const out = new Map();
  for (const event of events) {
    if (!event.txn || (!event.before && !event.after)) continue;
    const kept = out.get(event.txn);
    out.set(event.txn, { before: kept?.before || event.before, after: event.after || kept?.after });
  }
  return out;
}

export function account(events, { trackIds = [], beatsPerBar = 4, faders = null, laned = [] } = {}) {
  const actions = events.filter((event) => !['say', 'ask', 'answer'].includes(event.kind));
  const says = events.filter((event) => event.kind === 'say').sort((a, b) => a.seq - b.seq);
  const steps = buildSteps(actions, { beatsPerBar, faders });
  const states = statesByStep(actions);
  const shown = steps.filter((step) => !step.readOnly && ['applied', 'partial'].includes(step.outcome) && (step.changes.length || ALWAYS.has(step.action)));
  const entries = [];
  const said = shown.map((step, index) => sayFor(says, step, trackIds, shown[index - 1]));
  const under = new Map();
  for (const [index, say] of said.entries()) {
    if (say) under.set(say, [...(under.get(say) || []), ...stepTracks(shown[index], trackIds)]);
  }
  const { titles, journals } = wordsByStep(events);
  const named = announced(shown, said, titles);
  const curves = lanedAfter(steps, laned);
  const context = { beatsPerBar };
  const factFor = (step) => factOf(step, { ...context, laned: curves.get(step.key) }, journals.get(step.key));
  const entry = (step, index) => {
    const own = stepTracks(step, trackIds);
    const words = { agent: titles.get(step.key) || named.get(step.key) || null, fact: factFor(step), journal: journals.get(step.key) };
    return entryOf(step, said[index], trackIds, beatsPerBar, states, new Set((under.get(said[index]) || []).filter((id) => !own.includes(id))), words);
  };
  for (let i = 0; i < shown.length;) {
    const group = shown[i].group;
    let end = i + 1;
    while (group && end < shown.length && shown[end].group === group) end += 1;
    const run = shown.slice(i, end).map((step, offset) => entry(step, i + offset));
    // Balance moves read as one line apart from the rest, so a new part is not lost among them. An Undo or
    // Redo is named after what it took back, and a change the agent titled keeps its title, so neither joins.
    const line = (entry) => (['undo', 'redo'].includes(entry.action) || titles.has(entry.key) ? entry.key : balance(entry));
    for (let from = 0, to; from < run.length; from = to) {
      for (to = from + 1; to < run.length && line(run[to]) === line(run[from]);) to += 1;
      if (to - from >= 3) entries.push(merge(run.slice(from, to), { ...context, laned: curves.get(run[to - 1].key) }));
      else entries.push(...run.slice(from, to));
    }
    i = end;
  }
  const byKey = new Map(steps.map((step) => [step.key, step]));
  for (const entry of entries) {
    if (entry.undoes) {
      let earlier = byKey.get(entry.undoes);
      // A redo takes back an undo: it is named after what that undo had taken back.
      while (earlier && ['undo', 'redo'].includes(earlier.action) && byKey.get(earlier.undoes)) earlier = byKey.get(earlier.undoes);
      if (earlier) {
        entry.fact = (entry.action === 'redo' ? 'Put back: ' : 'Took back: ') + factFor(earlier);
        if (!entry.said) entry.title = entry.fact;
      }
    }
  }
  for (const event of events) {
    if (event.kind !== 'answer') continue;
    entries.push({ key: event.txn + ':answer', seq: event.seq, lastSeq: event.seq, at: event.at, action: 'answer', title: 'You answered: ' + event.answered, said: false, fact: 'You answered: ' + event.answered, why: 'I had asked: ' + event.question.text, values: [], more: 0, changes: [], tracks: [], bars: null, before: null, after: null, taken: false, count: 1 });
  }
  entries.sort((a, b) => a.seq - b.seq);
  return { entries: entries.reverse(), steps, says, titles };
}

const pillFor = (action) => (MEASURING.has(action) ? 'Measuring' : LISTENING.has(action) ? 'Listening' : action === 'render' || action === 'export' ? 'Mixing' : 'Working');

/** The card at the top: a question first, then what is under way, what comes next, and the last change. */
export function nowCard(page, told, { trackIds = [], clock = Date.now() } = {}) {
  const say = page.say && clock - time(page.say.at) < SAY_REACH_MS ? page.say : null;
  const newest = told.entries.find((entry) => entry.action !== 'answer') || null;
  // What was announced counts only until a change has followed it.
  const saidAfter = Boolean(say) && (told.says.at(-1)?.seq || 0) > (newest?.lastSeq || 0);
  const sayTracks = say ? trackIdsFor(say.tracks, trackIds) : [];
  if (page.question) {
    return { kind: 'ask', pill: 'Waiting for you', title: page.question.text, sub: 'Answer in the chat with your agent.', choices: page.question.choices, tracks: saidAfter ? sayTracks : [], bars: saidAfter ? say.bars || null : null, entry: null };
  }
  const running = told.steps.filter((step) => step.outcome === 'running');
  const reading = page.doing || [];
  if (running.length || reading.length) {
    const step = running.at(-1) || null;
    const call = step ? null : reading.at(-1);
    // A change is kept once it ends, so one still running is known only from what is being done now.
    const changing = call?.readOnly === false;
    const named = trackIdsFor([call?.args?.track].filter(Boolean), trackIds);
    // An announcement names what is under way until a change has followed it.
    const fresh = saidAfter;
    // A step under way has not done its thing yet, so it is named for what it is doing.
    const doing = step ? underWayWords(step.action, stepTracks(step, trackIds)) : changing ? underWayWords(call.action, named) : lookingWords(call.action);
    const agent = cleanIntent((step ? told.titles?.get(step.key) : call.title) || '', 80) || (fresh ? say.doing : '');
    const why = fresh && say.why ? say.why : step?.why?.kind === 'agent' ? step.why.text : running.length > 1 ? plural(running.length, 'change') + ' under way at once.' : fresh || step || changing ? '' : 'Nothing in the song changes while it does this.';
    const tracks = fresh && sayTracks.length ? sayTracks : step ? stepTracks(step, trackIds) : named;
    return { kind: 'work', pill: pillFor(step ? step.action : call.action), title: agent || doing, said: Boolean(agent), fact: agent ? doing : '', sub: why, choices: null, tracks, bars: fresh ? say.bars || null : null, entry: null };
  }
  if (saidAfter && clock - time(say.at) < NEXT_MS) {
    return { kind: 'work', pill: 'Up next', title: say.doing, said: true, sub: say.why || '', choices: null, tracks: sayTracks, bars: say.bars || null, entry: null };
  }
  if (newest && clock - time(newest.at) < DONE_MS) {
    return { kind: 'done', pill: newest.partial ? 'Partly done' : 'Done', title: newest.title, said: newest.said, fact: newest.said ? newest.fact : '', sub: newest.why, choices: null, tracks: newest.tracks, bars: newest.bars, entry: newest };
  }
  return { kind: 'rest', pill: 'Watching', title: 'Nothing changing right now', sub: newest ? 'The story below is up to date.' : 'What your agent does to this song shows up here.', choices: null, tracks: [], bars: null, entry: null };
}

/** What happened after a point the person last saw. */
export function awayCard(told, seen) {
  const entries = told.entries.filter((entry) => entry.lastSeq > seen && changedSong(entry));
  if (!entries.length) return null;
  const tracks = unique(entries.flatMap((entry) => entry.tracks));
  const count = entries.reduce((sum, entry) => sum + entry.count, 0);
  const where = tracks.length ? ' on ' + (tracks.length > 4 ? plural(tracks.length, 'track') : tracks.join(', ')) : '';
  // To hear it as it was left: the state before the oldest change that can be heard, against the newest.
  const from = [...entries].reverse().find((entry) => entry.before)?.before;
  const to = entries.find((entry) => entry.after)?.after;
  const left = from && to ? { key: 'away', before: from, after: to, bars: null } : null;
  return { kind: 'away', pill: 'Welcome back', title: 'While you were away', sub: plural(count, 'change') + where + '. The newest: ' + entries[0].fact + '.', choices: null, tracks, bars: null, entry: null, left };
}

export function ago(at, clock = Date.now()) {
  const seconds = Math.max(0, (clock - time(at)) / 1000);
  if (seconds < 8) return 'just now';
  if (seconds < 60) return Math.round(seconds / 5) * 5 + ' s ago';
  if (seconds < 3600) return Math.round(seconds / 60) + ' min ago';
  if (seconds < 86400) return Math.round(seconds / 3600) + ' h ago';
  return Math.round(seconds / 86400) + ' d ago';
}

const sourceOf = (stage) => { const key = stage?.key; return key ? (key.from?.[0] || key).track || null : null; };
const stageOf = (picture, change) => picture.tracks[change.target.track]?.fx?.find((item) => item.id === change.target.stage) || null;

function levelWords(change) {
  const t = change.target;
  const name = t.track || t.bus;
  if (t.kind === 'fader') return name + ' ' + (change.delta || change.after);
  if (t.kind === 'pan') return name + ' pan ' + change.after;
  if (t.kind === 'mute' || t.kind === 'solo') return name + (change.after === 'on' ? ' ' : ' not ') + (t.kind === 'mute' ? 'muted' : 'soloed');
  if (t.kind === 'send') return name + ' → ' + t.bus + ' ' + change.after;
  return name + ' return ' + change.after;
}

/** What the card at the top can draw for this change, or null when a pair of small pictures says it better. */
export function closeup(entry, before, after) {
  const changes = entry.changes.filter((change) => change.target);
  if (!changes.length) return null;
  for (const change of changes) {
    if (change.target.kind !== 'inserts' || !change.target.stage) continue;
    const stage = stageOf(after, change);
    const source = sourceOf(stage);
    const depth = Number(stage?.params?.range_db ?? stage?.params?.duck_db);
    const target = change.target.track;
    if (source && depth > 0 && after.tracks[source]?.notes && after.tracks[target]) return { kind: 'duck', source, target, depth, attack: (Number(stage.params.attack_ms) || 5) / 1000, release: (Number(stage.params.release_ms) || 120) / 1000, tracks: [source, target] };
  }
  const eq = changes.find((change) => change.target.kind === 'inserts' && (stageOf(after, change) || stageOf(before, change))?.fx === 'paw:eq');
  if (eq) return { kind: 'eq', track: eq.target.track, before: stageOf(before, eq), after: stageOf(after, eq), tracks: [] };
  const lane = changes.find((change) => change.target.kind === 'automation');
  if (lane && changes.every((change) => change.target.kind === 'automation' && change.target.track === lane.target.track)) {
    const target = lane.target.track;
    const now = after.tracks[target];
    const was = before.tracks[target];
    if (now && was && (now.lane || was.lane)) {
      const source = entry.tracks.find((id) => id !== target && after.tracks[id]?.notes) || null;
      return { kind: 'lane', source, target, tracks: source ? [source, target] : [target] };
    }
  }
  const written = changes.find((change) => change.target.kind === 'notes');
  if (written && changes.every((change) => change.target.track === written.target.track)) {
    const track = written.target.track;
    if (after.tracks[track]?.notes && before.tracks[track]?.notes) return { kind: 'notes', track, tracks: [] };
  }
  if (changes.every((change) => BALANCE.has(change.target.kind))) {
    const faders = changes.every((change) => change.target.kind === 'fader' && before.tracks[change.target.track] && after.tracks[change.target.track]);
    const ids = [...new Set(changes.map((change) => change.target.track))];
    if (faders && ids.length <= 5) return { kind: 'levels', ids, tracks: ids };
    return { kind: 'words', words: changes.map(levelWords), tracks: [] };
  }
  return null;
}

/** One sentence for people who do not see the picture. */
export function describe(spec, entry) {
  if (spec.kind === 'duck') return spec.source + ' above, ' + spec.target + ' below. ' + spec.target + ' dips by up to ' + spec.depth + ' dB each time ' + spec.source + ' plays.';
  if (spec.kind === 'lane') return 'The level of ' + spec.target + ' over two bars' + (spec.source ? ', under the hits of ' + spec.source : '') + '. The line is the new level.';
  if (spec.kind === 'eq') return 'The tone of ' + spec.track + '. The solid curve is the EQ now, the dashed one is how it was.';
  if (spec.kind === 'notes') return 'The ' + spec.track + ' notes. Grey notes are the ones from before.';
  if (spec.kind === 'levels') return 'Levels of ' + spec.ids.join(', ') + '. The thin outline is how loud each was before.';
  return entry.values.join(', ');
}

export const onsets = (picture, id, bpm, from, to) => (picture.tracks[id]?.notes || []).map(([beat, dur]) => [(beat * 60) / bpm, (dur * 60) / bpm]).filter(([at]) => at >= from - 0.05 && at < to);
const plays = (picture, id, bpm, from, to) => !picture.tracks[id]?.notes || onsets(picture, id, bpm, from, to).some(([at]) => at >= from);

/** The two bars shown: the ones being heard when the change reaches them, else the first where it can be seen. */
export function closeupWindow(spec, entry, before, after, t, seconds, position) {
  const length = Math.min(seconds, 2 * t.bar);
  if (spec.kind === 'notes') {
    const old = new Set(before.tracks[spec.track].notes.map(String));
    const now = new Set(after.tracks[spec.track].notes.map(String));
    const moved = [...after.tracks[spec.track].notes.filter((note) => !old.has(String(note))), ...before.tracks[spec.track].notes.filter((note) => !now.has(String(note)))];
    const first = moved.length ? Math.min(...moved.map((note) => note[0])) : 0;
    const bar = Math.floor(first / t.beatsPerBar + 1e-6);
    const last = entry.bars ? entry.bars[1] : bar + 2;
    const from = Math.max(0, Math.min(bar, last - 2)) * t.bar;
    return { from, length, follows: false };
  }
  const reach = entry.bars ? [(entry.bars[0] - 1) * t.bar, entry.bars[1] * t.bar] : [0, seconds];
  const ids = spec.tracks || [];
  // A lane change is shown where the new line leaves the old one, or there would be nothing to see.
  const moved = spec.kind !== 'lane' ? () => true : (from) => {
    const now = after.tracks[spec.target];
    const was = before.tracks[spec.target];
    for (let i = 0; i <= 32; i += 1) {
      const bar = (from + (i / 32) * length) / t.bar;
      if (Math.abs(laneAt(now.lane, now.gain_db, bar) - laneAt(was.lane, was.gain_db, bar)) > 0.05) return true;
    }
    return false;
  };
  const good = (from) => moved(from) && ids.every((id) => plays(after, id, t.bpm, from, from + length));
  const at = Math.floor(position / length) * length;
  if (at + length > reach[0] && at < reach[1] && good(at)) return { from: at, length, follows: true };
  const start = Math.floor(reach[0] / length) * length;
  for (const fits of [good, moved]) for (let from = start; from < reach[1]; from += length) if (fits(from)) return { from, length, follows: true };
  return { from: start, length, follows: true };
}
