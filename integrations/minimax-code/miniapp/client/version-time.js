export function musicalTime(seconds, version) {
  const [count, unit] = version.meter;
  const beats = seconds * version.bpm / 60 * unit / 4;
  return { bar: (version.startBar || 0) + Math.floor(beats / count), beat: beats % count };
}

export function alignedTime(seconds, from, to, mode) {
  if (mode === 'seconds') return seconds;
  const { bar, beat } = musicalTime(seconds, from);
  const [count, unit] = to.meter;
  // A shorter measure has no equivalent later beat. Stay inside that measure.
  return Math.max(0, ((bar - (to.startBar || 0)) * count + Math.min(beat, count - 0.001)) * 60 / to.bpm * 4 / unit);
}

export function matchGain(version, group) {
  if (!Number.isFinite(version.lufs)) return 1;
  const values = group.map((item) => item.lufs).filter(Number.isFinite);
  return 10 ** ((Math.min(version.lufs, ...values) - version.lufs) / 20);
}
