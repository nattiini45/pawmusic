// The choices of a strings instrument that need working out: what tuning a track is in when it names
// none, what carries over between recorded and modelled strings, and open strings typed by hand.

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = (midi) => NOTES[midi % 12] + (Math.floor(midi / 12) - 1);

const SETUP = ['type', 'name', 'preset', 'bank', 'path', 'tuning', 'settings'];
const sorted = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value);
const print = (engine) => JSON.stringify(SETUP.map((key) => sorted(engine?.[key]) ?? null));

/** Whether a track plays exactly this saved strings setup. */
export const sameSetup = (saved, engine) => print(saved) === print(engine);

/** Open strings typed as note names (E2, Bb1) or MIDI numbers; null when something is neither. */
export function readOpenStrings(text) {
  const out = String(text).trim().split(/[\s,]+/).filter(Boolean).map((token) => {
    if (/^\d+$/.test(token)) return Number(token);
    const match = /^([a-g])([#b]?)(-?\d)$/i.exec(token);
    if (!match) return NaN;
    const semitone = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }[match[1].toLowerCase()] + (match[2] === '#' ? 1 : match[2] ? -1 : 0);
    return 12 * (Number(match[3]) + 1) + semitone;
  });
  return out.length && out.every(Number.isFinite) ? out : null;
}

/** The tuning the engine uses when the track names none: the starting point's, else by the bank. */
export function impliedTuning(engine, preset) {
  if (preset?.tuning) return preset.tuning;
  return /bass/.test(engine.bank || preset?.bank || '') ? 'bass' : 'guitar';
}

const isBass = (tuning) => (Array.isArray(tuning) ? tuning.length <= 5 && tuning[0] < 36 : String(tuning).startsWith('bass'));

/**
 * The engine a track gets when it changes between recorded and modelled strings. A starting point belongs
 * to one of them, so its settings are written out and its name goes. Settings the other instrument does not
 * have go, a sample bank goes with the modelled ones, and the part stays in its tuning, `tuned` where the
 * engine had to work it out.
 */
export function switched(engine, name, catalogue, tuned) {
  const preset = catalogue.presets.find((item) => item.name === engine.preset);
  const known = new Set(catalogue.settings[name].map((control) => control.name));
  const keep = (settings) => Object.fromEntries(Object.entries(settings || {}).filter(([key]) => known.has(key)));
  const next = { type: 'strings', name };
  const settings = { ...keep(preset?.settings), ...keep(engine.settings) };
  const tuning = engine.tuning ?? tuned ?? impliedTuning(engine, preset);
  if (name === 'recorded') {
    if (isBass(tuning) && !/bass/.test(engine.bank || '')) next.bank = 'finger-bass';
    else if (engine.bank) next.bank = engine.bank;
  }
  if (engine.tuning !== undefined || impliedTuning(next, null) !== tuning) next.tuning = tuning;
  if (Object.keys(settings).length) next.settings = settings;
  return next;
}
