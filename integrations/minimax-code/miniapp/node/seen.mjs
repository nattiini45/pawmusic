// What the agent has read of each song. A write that replaces a whole list (an effect chain, the sends,
// a track's notes) names the revision that list was read at, so it is refused if the list moved on since.

// The part a read shows; '*' is the whole song.
export function readPart(action, args = {}) {
  switch (action) {
    case 'get.song': return '*';
    case 'get.track.automation': return 'automation:' + args.track;
    case 'get.song.sections': return 'sections';
    case 'get.abc':
    case 'get.midi': return 'notes:' + args.track;
    default: return null;
  }
}

export function agentReads() {
  const songs = new Map();
  const of = (id) => songs.get(id) ?? songs.set(id, new Map()).get(id);
  return {
    read(id, part, revision) {
      if (!part || !revision) return;
      if (part === '*') of(id).clear();
      of(id).set(part, revision);
    },
    revision: (id, part) => (part ? songs.get(id)?.get(part) ?? songs.get(id)?.get('*') : undefined),
    // After Undo or Redo the lists are back at what was read of the whole song, not at what was last written.
    rewound(id) {
      const map = songs.get(id);
      if (map) for (const part of [...map.keys()]) if (part !== '*') map.delete(part);
    },
  };
}
