// Pure roll-state rules used by Learn when it decides whether it may switch the roll.
export function rollBusy(midiReview, editing) {
  return Boolean(midiReview) || Boolean(editing);
}

export function rollNeedsLoad(midiTrack, midiLoaded, targetTrack) {
  return Boolean(targetTrack) && (midiTrack !== targetTrack || !midiLoaded);
}

export function rollLoadFailed(result) {
  return result === false;
}
