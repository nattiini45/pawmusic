// The same arithmetic as node/mix_machines.py, so a knob that is still being turned plays what will be saved.

export const rounded = (value) => Math.floor(value * 1000 + 0.5) / 1000;

export function rampValues(entry, amount, share) {
  return Object.fromEntries(Object.entries(entry.ramp || {}).map(([key, [low, high]]) => [key, rounded(low + (high - low) * (amount / 100) * (share / 100))]));
}

export const plays = (amount, share) => amount > 0 && share > 0;

export const knobRange = (knob) => [knob.min ?? 0, knob.max ?? 100];

/** The value at `at` (0 to 1) of a knob's travel, over values spread evenly along it. */
export function along(points, at) {
  const spans = points.length - 1;
  const i = Math.min(Math.floor(at * spans), spans - 1);
  return rounded(points[i] + (points[i + 1] - points[i]) * (at * spans - i));
}

/** One part as a starting point has it: the part's own settings, with the starting point's over them. */
export function partOf(definition, character, part) {
  const over = definition.characters[character]?.parts?.[part.id] || {};
  return { set: { ...part.set, ...over.set }, knobs: { ...part.knobs, ...over.knobs } };
}

/** Where every knob of a machine stands: as recorded, else where it starts. */
export const knobPositions = (definition, record) => Object.fromEntries(definition.knobs.map((knob) => [knob.id, record.knobs?.[knob.id] ?? knob.default ?? 50]));

export function knobValues(definition, moves, positions) {
  const values = {};
  for (const knob of definition.knobs) {
    const [low, high] = knobRange(knob);
    for (const [path, points] of Object.entries(moves[knob.id] || {})) values[path] = along(points, (positions[knob.id] - low) / (high - low));
  }
  return values;
}
