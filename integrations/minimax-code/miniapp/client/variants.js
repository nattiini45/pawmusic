// The named sounds of a track's instrument, from the table of names, as one list in the inspector.
import { state, h } from '/state.js';
import { currentInstrument } from '/core-synth.js';
import { hooks } from '/hooks.js';

const earlier = (row) => row.engine.params?.version === 'earlier' || row.engine.params?.tuning === 'original';

// The sounds of the instrument the track plays: { rows, picked } or null.
// A track from an older song shows its earlier sound until a variant is picked for it.
function variantRows(item) {
  const engine = item.engine || {};
  const kind = engine.type || 'synth';
  const name = engine.name || 'pluck';
  const own = state.variants.filter((row) => row.choice && row.engine.type === kind && row.engine.name === name);
  if (!own.length) return null;
  const main = state.variants.find((row) => row.id === own[0].of);
  // An instrument whose only variants are earlier ones is listed beside them as it is now.
  const rows = own.every(earlier) ? [{ ...main, engine: { ...main.engine, params: { version: 'current' } } }, ...own] : own;
  const stored = (kind === 'strings' ? engine.settings : engine.params) || {};
  let picked;
  if (currentInstrument(item, state.song.song)) {
    // The row whose setting the track holds, else the first, which is what plays by default.
    picked = Math.max(0, rows.findIndex((row) => Object.entries(row.engine.params || {}).some(([key, value]) => key !== 'tuning' && key !== 'version' && stored[key] === value)));
  } else {
    const flat = name === 'pluck' && engine.params?.tuning !== 'tuned';
    picked = rows.findIndex((row) => (flat ? row.engine.params?.tuning === 'original' : row.engine.params?.version === 'earlier'));
    // Copper lists its earlier repeats among its echoes.
    if (picked < 0) picked = rows.findIndex((row) => row.engine.params?.echo === 0);
  }
  return { rows, picked };
}

export function variantField(id, item) {
  const offered = variantRows(item);
  if (!offered) return null;
  return h(
    'fieldset',
    { class: 'variants', id: 'inspector-variant', disabled: item.locked },
    h('legend', { text: 'Sound' }),
    offered.rows.map((row, index) => h(
      'label',
      { class: 'variant' },
      h('input', {
        type: 'radio',
        name: 'variant-' + id,
        'aria-label': row.name + ' · sound of ' + id,
        checked: index === offered.picked,
        onchange: () => void hooks.setEngine(id, { type: row.engine.type, name: row.engine.name, params: row.engine.params }),
      }),
      h('span', {}, h('span', { class: 'variant-name', text: row.name }), h('span', { class: 'variant-about', text: row.line })),
    )),
  );
}
