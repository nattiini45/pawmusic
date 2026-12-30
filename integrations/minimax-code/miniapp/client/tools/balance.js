// Levelling the whole mix. A balance that is there may be meant, so it is first only checked, and what
// looks out of place is asked about. On request a first balance is proposed: the faders Studio would
// move, each with its reason, heard next to the mix as it is at equal loudness. Fixed rules on
// measurements work the moves out; nothing changes until kept.
import { state, h } from '/state.js';
import { postJson } from '/api.js';
import { trackTone } from '/controls.js';
import { pill, seg, menu, check } from './controls.js';
import { icon } from './icons.js';
import { num, MINUS } from './format.js';
import { channels, kindOf, nameOf, edit, songData, table, loadTable } from './store.js';
import { passage, tryOut, hear, stop, heard, barsText } from './audition.js';

const sessions = new Map();

const gainOf = (name) => Number(songData()?.tracks?.[name]?.gain_db) || 0;
const trackNames = () => channels().filter((c) => kindOf(c) === 'track').map(nameOf);
const signed = (v) => (v > 0 ? '+' : '') + num(v) + ' dB';

// The faders a proposal was worked out from. When any of them moves, the numbers no longer hold.
const stamp = () => trackNames().map((n) => n + ':' + gainOf(n)).join('|');

function fresh(lead, first = false) {
  return { phase: 'reading', lead, first, full: new Set(), excluded: new Set(), pick: null, at: 'now', heardFor: '', versions: null, note: '', round: 0 };
}

// `first` asks for a first balance; `full` names the tracks that may move past the usual limit.
const suggest = (songId, lead, full, first) => postJson('/api/tools/suggest', {
  id: songId, kind: 'levels', ...(lead ? { lead: 'track:' + lead } : {}), ...(full.size ? { full: [...full] } : {}), ...(first ? { first: true } : {}),
});

const taken = (answer) => ({ stamp: stamp(), moves: answer.moves || [], asked: answer.questions || [], ops: answer.ops || [], skipped: answer.skipped || [], warnings: answer.warnings || [] });

async function read(session, redraw) {
  const songId = state.songId;
  const still = () => sessions.get(songId) === session;
  try {
    const answer = await suggest(songId, session.lead, session.full, session.first);
    if (!still()) return;
    Object.assign(session, taken(answer), { phase: 'ready', lead: answer.lead || session.lead, pick: answer.moves?.[0]?.track || null });
  } catch (error) {
    if (!still()) return;
    Object.assign(session, { phase: 'failed', note: error.message });
  }
  redraw();
}

// Lets one track go all the way, or holds it back again. The others are worked out with it.
async function further(session, track, on, redraw) {
  const songId = state.songId;
  const full = new Set(session.full);
  if (on) full.add(track); else full.delete(track);
  stop();
  Object.assign(session, { measuring: true, note: '', round: session.round + 1, busy: false });
  redraw();
  try {
    const answer = await suggest(songId, session.lead, full, session.first);
    if (sessions.get(songId) !== session) return;
    Object.assign(session, taken(answer), { full, pick: track, at: 'now', heardFor: '', versions: null });
    session.excluded.delete(track);
  } catch (error) {
    session.note = error.message;
  }
  session.measuring = false;
  redraw();
}

const included = (session) => session.moves.filter((m) => !session.excluded.has(m.track));
const opsFor = (session) => {
  const names = new Set(included(session).map((m) => 'track:' + m.track));
  return session.ops.filter((op) => names.has(op.target));
};
const keyOf = (session) => included(session).map((m) => m.track).join('|');

// Renders the mix as it is and as proposed, matched in loudness, for the ticked moves.
async function listen(session, redraw) {
  const ops = opsFor(session);
  if (!ops.length || session.measuring) return;
  const round = session.round;
  const key = keyOf(session);
  if (session.heardFor !== key) {
    session.busy = true;
    redraw();
    try {
      const window = passage();
      const tried = await tryOut([{ name: 'Levels', why: 'Suggested levels', ops }], window);
      if (session.round !== round) return;
      session.versions = tried.versions;
      session.window = window;
      session.heardFor = key;
    } catch (error) {
      session.note = error.message;
      session.at = 'now';
    }
    session.busy = false;
  }
  if (session.versions && session.heardFor === key) hear(session.versions[session.at === 'now' ? 0 : 1], session.window);
  redraw();
}

const loudness = (version) => {
  const value = version?.channels?.master?.integrated_lufs;
  return Number.isFinite(value) ? value + (version.match_db || 0) : null;
};

// ---- the picture ---------------------------------------------------------

function picture(session, redraw) {
  const names = trackNames();
  const rows = names.map((name) => {
    const move = session.moves.find((m) => m.track === name);
    const now = gainOf(name);
    return { name, move, now, to: move ? move.to_db : now };
  });
  const all = rows.flatMap((r) => [r.now, r.to]);
  // A little room past the outermost fader, so its dot sits inside the picture.
  const top = Math.ceil(Math.max(0, ...all.map((v) => v + 1)) / 3) * 3;
  const bottom = Math.floor(Math.min(-12, ...all.map((v) => v - 1)) / 3) * 3;
  const at = (db) => ((top - db) / (top - bottom)) * 100;
  const ticks = [];
  for (let db = top; db >= bottom; db -= (top - bottom) > 24 ? 12 : (top - bottom) > 12 ? 6 : 3) ticks.push(db);

  const column = (row) => {
    const skipped = session.skipped.find((s) => s.track === row.name);
    const moving = row.move && !session.excluded.has(row.name);
    const state_ = skipped ? skipped.why.startsWith('locked') ? 'locked' : skipped.why : row.name === session.lead && !row.move ? 'lead, stays' : row.move ? signed(Math.round((row.to - row.now) * 10) / 10) : 'stays';
    const chart = h('span', { class: 'bal-chart', 'aria-hidden': 'true' },
      // Positions are named, not set: a phone lays the same numbers out sideways.
      row.move ? h('span', { class: 'bal-stem', style: '--at:' + Math.min(at(row.now), at(row.to)) + '%;--len:' + Math.abs(at(row.to) - at(row.now)) + '%' }) : null,
      h('span', { class: 'bal-now', style: '--at:' + at(row.now) + '%' }),
      moving ? h('span', { class: 'bal-to', style: '--at:' + at(row.to) + '%' }) : row.move ? null : h('span', { class: 'bal-to', style: '--at:' + at(row.now) + '%' }));
    const head = h('button', { type: 'button', class: 'bal-head', 'aria-pressed': String(session.pick === row.name),
      'aria-label': row.name + ', ' + num(row.now) + ' dB now' + (row.move ? ', proposed ' + num(row.to) + ' dB' : ', ' + state_),
      onclick: () => { session.pick = row.name; redraw(); } }, chart, h('b', { class: 'bal-name', title: row.name, text: row.name }), h('span', { class: 'bal-change', text: state_ }));
    const tick = row.move ? check('Balance › Include ' + row.name, !session.excluded.has(row.name), {
      change: (on) => {
        if (on) session.excluded.delete(row.name); else session.excluded.add(row.name);
        const playing = heard();
        stop();
        session.at = playing ? session.at : 'now';
        redraw();
        if (playing) void listen(session, redraw);
      },
    }) : h('span', { class: 'bal-none' });
    return h('li', { class: 'bal-col' + (session.pick === row.name ? ' on' : ''), style: '--pt:var(--pm-tone-' + trackTone(row.name) + ')' }, head, tick);
  };

  return h('div', { class: 'bal-stage' },
    h('div', { class: 'bal-axis', 'aria-hidden': 'true' }, ticks.map((db) => h('span', { style: 'top:' + at(db) + '%', text: (db < 0 ? MINUS + -db : db) + ' dB' }))),
    h('ul', { class: 'bal-cols', 'aria-label': 'Fader now and proposed, per track' }, rows.map(column)));
}

// What is wrong with the picked track and what moves, in plain words. The measured numbers are a tap away.
function reasonLine(session, redraw) {
  const move = session.moves.find((m) => m.track === session.pick);
  const skipped = session.skipped.find((s) => s.track === session.pick);
  if (!session.pick) return null;
  const text = move ? move.plain : skipped ? session.pick + ': ' + skipped.why + '.' : session.pick + ': already about right.';
  return h('div', { class: 'bal-why', style: '--pt:var(--pm-tone-' + trackTone(session.pick) + ')' },
    h('p', { role: 'status' }, h('span', { class: 'dotx' }), h('span', { text })),
    move ? h('button', { type: 'button', class: 'pill', 'aria-label': 'Balance › Numbers for ' + session.pick, 'aria-expanded': String(!!session.numbers),
      onclick: () => { session.numbers = !session.numbers; redraw(); } }, h('span', { text: session.numbers ? 'Hide numbers' : 'Numbers' })) : null,
    move && session.numbers ? h('p', { class: 'bal-numbers', text: move.reason }) : null);
}

// A gap past the limit may be meant, so it is asked about, not closed.
function questions(session, redraw) {
  const asked = session.moves.filter((m) => m.question || m.full);
  if (!asked.length) return null;
  // Two are shown; the rest come with a press, so the picture of the mix stays on the screen.
  const rest = asked.length - 2;
  return h('ul', { class: 'bal-asks', 'aria-label': 'Larger gaps' }, asked.slice(0, session.allAsked ? asked.length : 2).map((move) => {
    const name = move.track;
    const out = session.excluded.has(name);
    const answer = (text, run, label) => pill(text, run, { label: 'Balance › ' + label + ' ' + name, locked: session.measuring });
    const leave = (on) => { stop(); if (on) session.excluded.add(name); else session.excluded.delete(name); session.at = 'now'; redraw(); };
    const step = signed(Math.round((move.to_db - move.from_db) * 10) / 10);
    return h('li', { style: '--pt:var(--pm-tone-' + trackTone(name) + ')' },
      h('p', null, h('span', { class: 'dotx' }), h('b', { text: out ? name + ': left as it is.' : move.full ? name + ': all the way, ' + step + '.' : move.question }),
        move.question && !out ? h('span', { text: 'Moved ' + step + ' for now.' }) : null),
      h('span', { class: 'bal-answers' },
        out ? answer('Move it ' + step, () => leave(false), 'Move')
          : move.full ? answer('Hold it back', () => void further(session, name, false, redraw), 'Hold back')
            : answer('Go all the way: ' + signed(Math.round((move.beyond.to_db - move.from_db) * 10) / 10), () => void further(session, name, true, redraw), 'Go all the way'),
        out ? null : answer('Leave it', () => leave(true), 'Leave')));
  }), rest > 0 ? h('li', { class: 'more' }, pill(session.allAsked ? 'Show fewer' : rest + (rest === 1 ? ' more question' : ' more questions'),
    () => { session.allAsked = !session.allAsked; redraw(); }, { label: 'Balance › All questions' })) : null);
}

// What looks out of place in a balance that is left alone.
function checked(session, redraw) {
  if (!session.asked.length) return h('p', { class: 'hintline', role: 'status', text: 'No track looks out of place for its job.' });
  const rest = session.asked.length - 4;
  return h('ul', { class: 'bal-asks', 'aria-label': 'Balance questions' }, session.asked.slice(0, session.allAsked ? session.asked.length : 4).map((move) =>
    h('li', { style: '--pt:var(--pm-tone-' + trackTone(move.track) + ')' }, h('p', null, h('span', { class: 'dotx' }), h('b', { text: move.question })))),
  rest > 0 ? h('li', { class: 'more' }, pill(session.allAsked ? 'Show fewer' : rest + (rest === 1 ? ' more question' : ' more questions'),
    () => { session.allAsked = !session.allAsked; redraw(); }, { label: 'Balance › All questions' })) : null);
}

const leads = new Map();

/** The next look at the balance is around this track; null leaves the lead to Studio. */
export function startBalance(lead) {
  stop();
  sessions.delete(state.songId);
  leads.set(state.songId, lead);
}

/** The Balance view of the Mixer. */
export function balanceView(redraw) {
  if (!table.ready) void loadTable();
  const songId = state.songId;
  let session = sessions.get(songId);
  if (!session) {
    session = fresh(leads.get(songId) ?? null);
    leads.delete(songId);
    sessions.set(songId, session);
    void read(session, redraw);
  }
  const again = (lead, first = session.first) => {
    stop();
    const next = fresh(lead ?? session.lead, first);
    sessions.set(songId, next);
    redraw();
    void read(next, redraw);
  };
  const lead = session.lead;
  const head = h('header', { class: 'bal-top' },
    h('div', null,
      h('h2', { text: !session.first ? 'Check the balance' : lead ? 'Balance the mix around ' + lead : 'Balance the mix' }),
      h('p', { class: 'hintline', text: session.first
        ? 'A first balance for a rough mix, from each track’s job and the lead. It helps only a little. No move is over 6 dB unless you say so, and nothing changes until you keep it.'
        : 'Your levels stay as they are. What looks out of place is only asked about, since it may be meant.' })),
    h('span', { class: 'ch-grow' }));
  const root = h('div', { class: 'paw mx bal' }, head);
  if (session.phase === 'reading') {
    root.append(h('p', { class: 'bal-wait', role: 'status', text: 'Rendering the song and measuring every track. Nothing is changed.' }));
    return root;
  }
  if (session.phase === 'failed') {
    root.append(h('p', { class: 'bal-wait', role: 'status', text: session.note }), h('div', { class: 'bal-acts' }, pill('Measure again', () => again())));
    return root;
  }
  if (session.stamp !== stamp()) {
    stop();
    root.append(h('p', { class: 'bal-wait', role: 'status', text: 'The faders have changed since this was measured.' }), h('div', { class: 'bal-acts' }, pill('Measure again', () => again(undefined, false), { cls: 'strong' })));
    return root;
  }
  if (session.phase === 'kept') {
    root.append(h('p', { class: 'bal-wait', role: 'status', text: session.note }), h('div', { class: 'bal-acts' }, pill('Measure again', () => again(undefined, false))));
    return root;
  }
  const count = included(session).length;
  head.append(menu('Balance › Lead: ' + (lead || 'none'), [h('span', { text: 'Lead: ' + (lead || 'none') }), icon('chev')], trackNames().map((n) => [n, n]), (name) => again(name), { cls: 'types' }));
  if (!session.first) {
    root.append(...[
      session.warnings.length ? h('div', { class: 'banner plugin', role: 'status' }, icon('wait'), h('p', { text: session.warnings.join(' ') })) : null,
      checked(session, redraw),
      h('footer', { class: 'bal-acts' },
        h('span', { class: 'ch-grow' }),
        pill('Measure again', () => again()),
        pill('Make a first balance', () => again(undefined, true))),
    ].filter(Boolean));
    return root;
  }
  if (session.moves.length) {
    head.append(seg('Balance › Hear', [['now', 'Now'], ['proposed', 'Proposed']], session.at, {
      cls: 'hear', pick: (at) => { session.at = at; void listen(session, redraw); },
    }));
    if (heard()) head.append(pill('Stop', () => { stop(); redraw(); }));
  }
  const both = loudness(session.versions?.[0]);
  root.append(
    ...[
      session.busy ? h('p', { class: 'hintline', role: 'status', text: 'Rendering both versions…' }) : null,
      session.measuring ? h('p', { class: 'hintline', role: 'status', text: 'Measuring again…' }) : null,
      !session.busy && heard() && both !== null ? h('p', { class: 'hintline', text: 'Both play at ' + num(Math.round(both * 10) / 10) + ' LUFS. ' + barsText(session.window) + '.' }) : null,
      session.note ? h('p', { class: 'hintline', role: 'status', text: session.note }) : null,
      session.warnings.length ? h('div', { class: 'banner plugin', role: 'status' }, icon('wait'), h('p', { text: session.warnings.join(' ') })) : null,
      questions(session, redraw),
      picture(session, redraw),
      reasonLine(session, redraw),
      session.moves.length ? null : h('p', { class: 'hintline', role: 'status', text: 'Every track already sits about right.' }),
      h('footer', { class: 'bal-acts' },
        h('span', { class: 'bal-legend' }, h('span', { class: 'bal-key now' }), 'Now', h('span', { class: 'bal-key to' }), 'Proposed'),
        h('span', { class: 'ch-grow' }),
        pill('Measure again', () => again()),
        session.moves.length ? pill('Discard', () => { stop(); session.excluded = new Set(session.moves.map((m) => m.track)); session.at = 'now'; redraw(); }) : null,
        session.moves.length ? pill(count === 1 ? 'Keep 1 move' : 'Keep ' + count + ' moves', async () => {
          stop();
          const result = await edit(opsFor(session), { why: 'Levelled the mix around ' + (session.lead || 'the group') });
          // Say what was kept; measuring again is asked for, not started on its own.
          if (result) Object.assign(session, { phase: 'kept', stamp: stamp(), note: count === 1 ? 'Kept 1 move. Undo takes it back.' : 'Kept ' + count + ' moves. Undo takes them back.' });
          redraw();
        }, { cls: 'strong', locked: !count || session.measuring }) : null),
    ].filter(Boolean));
  return root;
}
