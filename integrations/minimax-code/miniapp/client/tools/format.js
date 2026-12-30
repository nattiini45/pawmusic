// How values read, the same everywhere in the tool interface.
export const MINUS = '−';

export const num = (value, digits = 1) => (value < 0 && Math.abs(value) >= 0.5 * 10 ** -digits ? MINUS : '') + Math.abs(value).toFixed(digits);
export const signed = (value, digits = 1) => {
  const near = 0.5 * 10 ** -digits;
  return (value >= near ? '+' : value <= -near ? MINUS : '') + Math.abs(value).toFixed(digits);
};
export const fHz = (f) => (f < 10 ? f.toFixed(2) + ' Hz' : f < 1000 ? Math.round(f) + ' Hz' : (f / 1000).toFixed(f < 10000 ? 2 : 1) + ' kHz');
export const fDb = (v) => signed(v) + ' dB';
export const fMs = (v) => (v < 10 ? v.toFixed(v < 1 ? 2 : 1) : String(Math.round(v))) + ' ms';

const SIGNED = /(^|_)(gain|makeup|db|out|range|trim|amount_db)(_|$)/;

export function formatFor(spec) {
  const { unit, name } = spec;
  if (unit === 'Hz') return fHz;
  if (unit === 'ms') return fMs;
  if (unit === '%') return (v) => Math.round(v) + '%';
  if (unit === 'dB') {
    const plain = /threshold|open_db|close_db|ceiling/.test(name);
    return (v) => (plain || !SIGNED.test(name) ? num(v) : signed(v)) + ' dB';
  }
  if (unit === ':1') return (v) => v.toFixed(v < 10 ? 1 : 0) + ' : 1';
  // Below the first fret the part decides where the hand is.
  if (unit === 'fret' && name === 'position') return (v) => (v < 0 ? 'Automatic' : Math.round(v) + ' fret');
  if (unit === 'samples') return (v) => Math.round(v) + ' samples';
  if (spec.name === 'q') return (v) => v.toFixed(2);
  return (v) => (Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : v.toFixed(2)) + (unit ? ' ' + unit : '');
}

const WORDS = {
  bell: 'Bell', prop_bell: 'Proportional bell', low_shelf: 'Low shelf', high_shelf: 'High shelf', tilt: 'Tilt', band_shelf: 'Band shelf',
  notch: 'Notch', highpass: 'High-pass', lowpass: 'Low-pass', low_pair: 'Low pair', high_pair: 'High pair',
  stereo: 'Stereo', mid: 'Mid', side: 'Side', left: 'Left', right: 'Right',
  minimum: 'Minimum', linear: 'Linear', low: 'Low', medium: 'Medium', high: 'High',
  down: 'Down', up: 'Up', peak: 'Peak', rms: 'Average', clean: 'Clean', punch: 'Punch', warm: 'Warm',
  off: 'Off', key: 'Key', removed: 'Removed', above: 'Above', below: 'Below', band: 'This band', full: 'Whole signal',
  gate: 'Gate', duck: 'Duck', auto: 'Auto', on: 'On',
};
export const word = (value) => WORDS[value] || String(value).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** What a choice's value is called: its own name where the table gives one, else the value's word. */
export const nameOf = (spec, value) => spec.names?.[spec.values.indexOf(value)] || word(value);

/** A control whose names and lines follow another choice, cut down to the ones that go with it now. */
export function following(spec, def, params) {
  if (!spec.follows) return spec;
  const lead = def.controls.find((c) => c.name === spec.follows);
  const at = Math.max(0, lead.values.indexOf(valueOf(lead, params))) * spec.values.length;
  const cut = (list) => list?.slice(at, at + spec.values.length);
  return { ...spec, names: cut(spec.names), lines: cut(spec.lines) };
}

// A control value as the number the engine sets and as the song keeps it.
export const toNumber = (spec, value) => (spec.scale === 'choice' && typeof value === 'string' ? spec.values.indexOf(value) : typeof value === 'boolean' ? Number(value) : value);
export const fromNumber = (spec, value) => (spec.scale === 'choice' ? spec.values[value] : spec.scale === 'switch' ? Boolean(value) : value);

/** The value a control has: what the song says, else the control's default. */
export function valueOf(spec, holder) {
  const given = holder ? holder[spec.name] : undefined;
  if (given === undefined || given === null) return spec.scale === 'choice' ? spec.values[spec.default] : spec.scale === 'switch' ? Boolean(spec.default) : spec.default;
  if (spec.scale === 'choice') return typeof given === 'number' ? spec.values[given] : given;
  if (spec.scale === 'switch') return Boolean(given);
  return given;
}

export const round = (value, step) => {
  if (!step) return value;
  return Number((Math.round(value / step) * step).toFixed(6));
};
