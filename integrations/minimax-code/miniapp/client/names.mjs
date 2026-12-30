// Reading the table of names (names.json): search by any name a producer uses, the operations that add
// an effect or a machine, and what to call a tool that was set up under one of those names.

export const KINDS = ['machine', 'effect', 'instrument', 'action'];

export const plain = (text) => String(text ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

function score(entry, q, words) {
  const name = plain(entry.name);
  const also = (entry.also || []).map(plain);
  if (name === q) return 100;
  if (also.includes(q)) return 90;
  if (name.startsWith(q)) return 80;
  if (also.some((a) => a.startsWith(q))) return 70;
  if (name.includes(q)) return 60;
  if (also.some((a) => a.includes(q))) return 50;
  const all = [name, ...also, plain(entry.group)].join(' ').split(' ');
  return words.every((w) => all.some((part) => part.startsWith(w))) ? 40 : 0;
}

// A variant typed by its own name: all of it, or in more than one word what follows its tool or machine.
const namesOwn = (entry, q, words) => plain(entry.name) === q || (words.length > 1 && plain(entry.name.replace(/^[^:,]*[:,]/, '')) === q);

/** Entries that answer to the query: one typed by its own name first, then tools and instruments before
 * their variants, then the closest; table order breaks ties. */
export function search(entries, query, limit = 20) {
  const q = plain(query);
  if (!q) return [];
  const words = q.split(' ');
  return entries
    .map((entry, at) => ({ entry, at, score: score(entry, q, words) }))
    .filter((hit) => hit.score)
    .sort((a, b) => namesOwn(b.entry, q, words) - namesOwn(a.entry, q, words) || Boolean(a.entry.of) - Boolean(b.entry.of) || b.score - a.score || KINDS.indexOf(a.entry.kind) - KINDS.indexOf(b.entry.kind) || a.at - b.at)
    .slice(0, limit)
    .map((hit) => hit.entry);
}

/** The one entry a name or id stands for, or null when it is not clear which. */
export function find(entries, name) {
  const q = plain(name);
  const exact = entries.find((e) => e.id === name || plain(e.name) === q);
  if (exact) return exact;
  const also = entries.filter((e) => (e.also || []).some((a) => plain(a) === q));
  return also.length === 1 ? also[0] : null;
}

export function where(entry) {
  if (entry.where) return entry.where;
  if (entry.kind === 'machine') return 'Shelf › Machines';
  return 'Shelf › ' + (entry.kind === 'effect' ? 'Effects' : 'Instruments') + ' › ' + entry.group;
}

/** The operations that put an effect or a machine on a channel. */
export function opsFor(entry, target, midi = '') {
  // Some machines hold no tools of their own: they open what Studio already does.
  if (entry.face) return [];
  if (entry.kind === 'machine') {
    return entry.setting ? [{ op: 'use', target, setting: entry.setting }]
      : [{ op: 'machine', target, machine: entry.machine, ...(entry.character ? { character: entry.character } : {}) }];
  }
  if (entry.kind !== 'effect') return [];
  return [{ op: 'add', target, tool: entry.add.tool, ...(entry.add.params ? { params: structuredClone(entry.add.params) } : {}), ...(entry.add.follows_notes && midi ? { notes_from: midi } : {}) }];
}

/** The sounds of the tool a stage is: the entry it was set up as, or that entry's own, and those listed
 * under it (`of`). `current` is the one that is on, or ''. Null where there is nothing to choose between.
 * `controls` are the tool's, for their defaults. */
export function soundsOf(entries, stage, controls = []) {
  const effects = entries.filter((entry) => entry.kind === 'effect' && entry.add?.tool === stage?.fx);
  const named = namedAs(effects, stage);
  const main = named ? effects.find((entry) => entry.id === (named.of || named.id))
    : [false, true].map((matched) => effects.find((entry) => !entry.of && Boolean(entry.match) === matched && effects.some((other) => other.of === entry.id))).find(Boolean);
  const under = main ? effects.filter((entry) => entry.of === main.id) : [];
  if (!under.length) return null;
  const items = [main, ...under];
  if (items.includes(named)) return { items, current: named.id };
  // Without a match of its own, a sound is on while every control that any of them sets is as it sets it.
  const set = new Set(items.flatMap((entry) => Object.keys(entry.add.params || {})));
  const value = (params, key) => params?.[key] ?? controls.find((control) => control.name === key)?.default;
  const on = set.size ? items.find((entry) => [...set].every((key) => value(stage.params, key) === value(entry.add.params, key)))
    : Object.keys(stage.params || {}).length ? undefined : main;
  return { items, current: on?.id || '' };
}

/** The operation that sets a tool to one of its sounds: its defaults, then what the sound changes. */
export function soundOp(entry, target, stage) {
  return { op: 'set', target, tool: stage.id, params: { ...Object.fromEntries(Object.keys(stage.params || {}).map((key) => [key, null])), ...structuredClone(entry.add.params || {}) } };
}

/** The effect a stage was set up as: its most specific match, so a chorus set to phaser is a Phaser. */
export function namedAs(entries, stage) {
  let best = null;
  for (const entry of entries) {
    if (entry.kind !== 'effect' || !entry.match || entry.add.tool !== stage?.fx) continue;
    const keys = Object.keys(entry.match);
    if (!keys.every((key) => stage.params?.[key] === entry.match[key])) continue;
    if (!best || keys.length > Object.keys(best.match).length) best = entry;
  }
  return best;
}
