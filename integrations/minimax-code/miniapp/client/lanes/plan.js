// Which tracks a worker can run ahead of the playhead, and in which groups: tracks joined by a
// key or a link are run together, as the export splits them.
import { liveStart } from '../core-host.js';

// Cuts a song into groups of tracks. A track the returns or the master hear before its tools
// stays with the audio thread, with every track it is joined to.
export function groupsOf(song) {
  const tracks = Object.keys(song.tracks || {});
  const group = new Map(tracks.map((name) => [name, new Set([name])]));
  const stays = new Set();
  const links = new Map();
  const join = (a, b) => {
    if (!group.has(a) || !group.has(b) || group.get(a) === group.get(b)) return;
    const joined = new Set([...group.get(a), ...group.get(b)]);
    for (const member of joined) group.set(member, joined);
  };
  // owner is null for a return or the master.
  const visit = (owner, value) => {
    if (Array.isArray(value)) {
      for (const child of value) visit(owner, child);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (value.link) {
      const name = String(value.link);
      if (!links.has(name)) links.set(name, []);
      links.get(name).push(owner);
    }
    const key = value.key;
    if (key && typeof key === 'object') {
      for (const source of key.from || [key]) {
        if (!source || typeof source.track !== 'string') continue;
        if (owner !== null) join(owner, source.track);
        else if (source.tap === 'pre' && group.has(source.track)) stays.add(source.track);
      }
    }
    for (const child of Object.values(value)) visit(owner, child);
  };
  for (const name of tracks) {
    const chain = song.tracks[name].fx;
    if (Array.isArray(chain)) visit(name, chain.slice(liveStart(chain)));
  }
  for (const bus of Object.values(song.returns || {})) visit(null, bus && bus.chain);
  visit(null, song.master && song.master.fx);
  // A link that a bus shares with tracks ties them to it.
  for (const owners of links.values()) {
    if (owners.includes(null)) {
      for (const owner of owners) if (owner !== null) stays.add(owner);
    } else for (const owner of owners) join(owners[0], owner);
  }
  return [...new Set(group.values())]
    .filter((members) => ![...members].some((name) => stays.has(name)))
    .map((members) => tracks.filter((name) => members.has(name)));
}

// Groups a worker may run: every member has a stem Live holds and none is kept on the audio thread.
export const eligible = (groups, has) => groups.filter((members) => members.every(has));

// Roughly what a track costs: its live tools, and a little for carrying it.
export const costOf = (song, name) => {
  const chain = song.tracks[name].fx;
  return 0.2 + (Array.isArray(chain) ? chain.length - liveStart(chain) : 0);
};

// The song one group's core is given: its tracks as they are, without sends, returns and master.
// A solo anywhere in the song mutes them as in the whole mix.
export function groupSong(song, members) {
  const anySolo = Object.values(song.tracks || {}).some((track) => track.solo);
  const tracks = {};
  for (const name of members) {
    const track = song.tracks[name];
    const automation = track.automation ? { ...track.automation } : undefined;
    if (automation) delete automation.sends;
    const clean = { ...track, mute: Boolean(track.mute || (anySolo && !track.solo)), solo: false };
    delete clean.sends;
    if (automation) clean.automation = automation;
    tracks[name] = clean;
  }
  // The rest of the song goes as it is, tempo and metre among it, so that a key added later
  // reaches the workers too. Left out is what a group's sound never depends on.
  const { tracks: all, returns, master, sections, loop, ...rest } = song;
  return { ...rest, tracks, master: {} };
}

// Seconds a tool has to run before a jump for what follows to be as in the export: measured
// against a run from the start, where each is at least 85 dB below the sound's peak. A tool that
// is not listed keeps what it heard longest (delay, smooth).
const PRE_ROLL = {
  'paw:eq': 0.1, 'paw:trim': 0.1, 'paw:width': 0.1, 'paw:strip': 0.1, 'paw:transient': 0.1,
  'paw:drive': 0.25, 'paw:tape': 0.25, 'paw:chorus': 0.25, 'paw:gate': 0.25, 'paw:deess': 0.25, 'paw:multiband': 0.25, 'paw:limit': 0.25,
  'paw:comp': 0.5, 'paw:reverb': 1,
};
export const LONGEST_PRE_ROLL = 1.5;

// A tool that lets go slowly needs that long to be back where it was: after nine times its release
// what it did before is 78 dB down. A trim that ducks lets go in 80 ms unless it says otherwise.
function letGo(stage) {
  const params = stage.params || {};
  const times = Object.keys(params).filter((name) => name.endsWith('release_ms')).map((name) => Number(params[name]) || 0);
  if (params.duck_db && params.release_ms === undefined) times.push(80);
  return Math.min(LONGEST_PRE_ROLL, (9 * Math.max(0, ...times)) / 1000);
}

export const preRollOf = (chain) => (Array.isArray(chain) ? chain.slice(liveStart(chain)).reduce((most, stage) => (stage && stage.bypass !== true ? Math.max(most, PRE_ROLL[stage.fx] ?? LONGEST_PRE_ROLL, letGo(stage)) : most), 0) : 0);

// Echoes and long or frozen tails cannot be rebuilt by a short run before the place a worker starts
// from, so a chain that holds one stays with the audio thread, which never forgets them.
export const remembers = (chain) => Array.isArray(chain) && chain.slice(liveStart(chain)).some((stage) => stage && (stage.fx === 'paw:delay' || stage.fx === 'paw:reverb'));

// What the returns and the master need, for the audio thread's own run before a jump.
export const busPreRoll = (song) => Math.max(0, ...Object.values(song.returns || {}).map((bus) => preRollOf(bus && bus.chain)), preRollOf(song.master && song.master.fx));

// Spreads groups over n workers, the costly ones first. One that 'kept' places on a worker stays
// there, with what its tools have heard.
export function spread(song, groups, n, kept = () => -1) {
  const bins = Array.from({ length: n }, () => ({ cost: 0, groups: [] }));
  const cost = (members) => members.reduce((sum, name) => sum + costOf(song, name), 0);
  const put = (bin, members) => {
    bin.cost += cost(members);
    bin.groups.push(members);
  };
  const free = [];
  for (const members of groups) {
    const at = kept(members);
    if (at >= 0 && at < n) put(bins[at], members);
    else free.push(members);
  }
  for (const members of free.sort((a, b) => cost(b) - cost(a))) put(bins.reduce((a, b) => (b.cost < a.cost ? b : a)), members);
  return bins.map((bin) => bin.groups);
}
