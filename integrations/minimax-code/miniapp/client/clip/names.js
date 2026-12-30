// Values as a musician says them. Numbers with units live in All controls.
const DEGREE = ['unison', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh'];

/** A harmony interval in scale steps: 2 is "a third up". */
export function intervalName(steps) {
  if (!steps) return 'unison';
  const way = steps > 0 ? ' up' : ' down';
  const n = Math.abs(steps);
  if (n === 7) return 'an octave' + way;
  if (n === 14) return 'two octaves' + way;
  if (n > 7) return 'an octave and a ' + DEGREE[n - 7] + way;
  return 'a ' + DEGREE[n] + way;
}

export const INTERVALS = [2, -2, 4, -3, 5, 7, -7].map((steps) => [steps, intervalName(steps)]);

export const SPEEDS = [['tight', 'Tight', 0], ['firm', 'Firm', 40], ['easy', 'Easy', 120], ['loose', 'Loose', 300]];
export const speedWord = (ms) => (ms <= 10 ? 'tight' : ms <= 70 ? 'firm' : ms <= 180 ? 'easy' : 'loose');

const percent = (v) => Math.round(v * 100) + ' %';
export const vibratoWord = (v) => (v === 1 ? 'as sung' : v === 0 ? 'flat' : (v < 1 ? 'calmer, ' : 'wider, ') + percent(v));
export const driftWord = (v) => (v === 1 ? 'as sung' : v === 0 ? 'none' : (v < 1 ? 'steadier, ' : 'more, ') + percent(v));
export const timingWord = (v) => (v === 1 ? 'as sung' : (v < 1 ? 'shorter, ' : 'longer, ') + percent(v));
export const formantWord = (st) => (!st ? 'as sung' : (st > 0 ? 'brighter ' : 'darker ') + Math.abs(st).toFixed(1));
export const panWord = (pan) => (!pan ? 'centre' : Math.round(Math.abs(pan) * 100) + (pan < 0 ? ' left' : ' right'));

export const lengthWord = (v) => (v === 1 ? 'as recorded' : timingWord(v));
export const pitchWord = (st) => (!st ? 'Pitch as recorded' : (st > 0 ? '+' : '\u2212') + Number(Math.abs(st).toFixed(2)) + ' st');
export const PITCHES = [12, 7, 5, 4, 3, 2, 1, 0, -1, -2, -3, -4, -5, -7, -12].map((st) => [String(st), pitchWord(st)]);

// What can make a clip longer, shorter, higher or lower: name, and what it is for.
export const METHODS = [
  ['auto', 'Automatic', 'chosen for the recording'],
  ['chords', 'Chords', 'chords and whole mixes: smooth, with tight drums'],
  ['smooth', 'Smooth', 'held sound, softer attacks'],
  ['waveform', 'Waveform', 'exact attacks; chords can waver'],
  ['drums', 'Drums', 'hits as recorded'],
  ['voice', 'One voice', 'one sung line; the only one that tunes notes'],
];

/** How far a note was moved from where it was sung. */
export function moveWord(semitones) {
  const n = Math.round(semitones);
  if (!n) return 'as sung';
  const size = Math.abs(n) === 1 ? 'a half step' : Math.abs(n) === 2 ? 'a step' : Math.abs(n) + ' half steps';
  return size + (n > 0 ? ' up' : ' down');
}

export const scaleName = (scale) => scale.replace(/_/g, ' ');
