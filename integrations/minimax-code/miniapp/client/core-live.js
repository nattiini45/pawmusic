// The page's side of the core in Live: loading engine/paw-core.wasm, the worklet
// node, and the measuring pass for automatic values.
import { CORE_PROCESSOR } from '/core-worklet.js';
import { liveStart } from '/core-host.js';
import { Lanes } from '/lanes/lanes.js';

export { liveStart };

const MODULE = '/core-worklet.js';
const PATH = '/engine/paw-core.wasm';
// How long a Play waits for the measured automatic values before it starts on
// the running estimate and takes them over when they arrive.
const MEASURE_WAIT_MS = 3000;
// The longest a load waits to learn what the song costs.
const WEIGH_WAIT_MS = 1500;
// A new print of the same song starts its pass again only this soon after the pass first began. Later the
// pass ends and the print is measured after it: stopped for each of many prints, it would never end.
const RESTART_MS = 15000;
// After sound was lost, measuring rests until this long passes without more.
const REST_MS = 3000;

// Whether Live cannot do without the core for this song: a track ends in built-in tools.
export function hasNative(song) {
  if (!song) return false;
  const native = (chain) => Array.isArray(chain) && liveStart(chain) < chain.length;
  return Object.values(song.tracks || {}).some((t) => native(t.fx))
    || Object.values(song.returns || {}).some((r) => native(r.chain))
    || native(song.master && song.master.fx) || Boolean(song.master && song.master.mix === 'core');
}

// The song with the notes the render read from its MIDI tracks, keyed
// "track:<id>/<stage>", "return:<name>/<stage>" or "master/<stage>".
export function withNotes(song, notes) {
  if (!song || !notes || !Object.keys(notes).length) return song;
  const fill = (chain, where) => (Array.isArray(chain) ? chain.map((s) => (s && notes[where + '/' + s.id] ? { ...s, notes: notes[where + '/' + s.id] } : s)) : chain);
  const each = (group, key, kind) => Object.fromEntries(Object.entries(group || {}).map(([name, v]) => [name, v && v[key] ? { ...v, [key]: fill(v[key], kind + name) } : v]));
  const out = { ...song };
  if (song.tracks) out.tracks = each(song.tracks, 'fx', 'track:');
  if (song.returns) out.returns = each(song.returns, 'chain', 'return:');
  if (song.master && song.master.fx) out.master = { ...song.master, fx: fill(song.master.fx, 'master') };
  return out;
}

// One measuring worker for the page: it keeps what it measured of each part, across changes and cores.
let measurer = null;
let lastJob = 0;
// Which stem a part heard: a new buffer is a new stem.
const stemNumbers = new WeakMap();
let lastStem = 0;
function stemNumber(buffer) {
  if (!buffer) return 0;
  if (!stemNumbers.has(buffer)) stemNumbers.set(buffer, ++lastStem);
  return stemNumbers.get(buffer);
}

// What the tools in a chain, a channel or a whole part of the song are keyed from.
function keys(value, found = []) {
  if (value && typeof value === 'object') {
    if (value.key && typeof value.key === 'object') found.push(...(value.key.from || [value.key]));
    Object.values(value).forEach((item) => keys(item, found));
  }
  return found;
}

// The tracks that hear one another through a key or a link of a tool that runs live, as groups; a track on its
// own is a group of one. null when a return or the master is linked to a track, or a track hears a return, and
// only the whole song will do.
function hearing(song) {
  const tracks = song.tracks || {};
  const groups = new Map(Object.keys(tracks).map((id) => [id, new Set([id])]));
  const links = new Map();
  let whole = false;
  const join = (a, b) => {
    if (!groups.has(a) || !groups.has(b) || groups.get(a) === groups.get(b)) return;
    for (const id of groups.get(b)) {
      groups.get(a).add(id);
      groups.set(id, groups.get(a));
    }
  };
  const visit = (owner, value) => {
    if (Array.isArray(value)) value.forEach((item) => visit(owner, item));
    else if (value && typeof value === 'object') {
      if (value.link) {
        if (!links.has(value.link)) links.set(value.link, owner);
        else if (owner === null || links.get(value.link) === null) whole = true;
        else join(links.get(value.link), owner);
      }
      if (owner !== null && value.key && typeof value.key === 'object') {
        for (const source of value.key.from || [value.key]) {
          if (source.return) whole = true;
          else join(owner, source.track);
        }
      }
      Object.values(value).forEach((item) => visit(owner, item));
    }
  };
  const live = (chain) => (Array.isArray(chain) ? chain.slice(liveStart(chain)) : []);
  for (const [id, track] of Object.entries(tracks)) visit(id, live(track.fx));
  for (const bus of Object.values(song.returns || {})) visit(null, live(bus.chain));
  visit(null, live(song.master?.fx));
  return whole ? null : groups;
}

// The song holding only these tracks and returns, and the master only when asked for.
function part(song, ids, returns, master) {
  const names = new Set(returns);
  const only = (sends) => Object.fromEntries(Object.entries(sends || {}).filter(([bus]) => names.has(bus)));
  const tracks = Object.fromEntries(Object.keys(song.tracks || {}).filter((id) => ids.has(id)).map((id) => {
    const track = { ...song.tracks[id] };
    if (track.sends) track.sends = only(track.sends);
    if (track.automation?.sends) track.automation = { ...track.automation, sends: only(track.automation.sends) };
    return [id, track];
  }));
  return { ...song, tracks, returns: Object.fromEntries(Object.entries(song.returns || {}).filter(([name]) => names.has(name))), master: master ? song.master : {} };
}

const differs = (a, b) => JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);

// What a change can have reached since the values in use were measured: the passes to run, the changed tracks
// first and then the returns and the master they feed. null when the whole song is to be measured again.
// before and after are { song, stems }, stems by track id and 'return:<name>'; lanes: the values in use.
export function remeasure(before, after, lanes) {
  const a = before.song;
  const b = after.song;
  const groups = hearing(b);
  if (!groups || ['bpm', 'time_signature', 'bars', 'bar_seconds'].some((key) => differs(a[key], b[key]))) return null;
  const ids = Object.keys(b.tracks || {});
  const liveOf = (track) => [(track?.fx || []).slice(liveStart(track?.fx)), track?.automation?.fx];
  const stem = (id) => before.stems.get(id) !== after.stems.get(id);
  const soloed = ids.some((id) => Boolean(a.tracks?.[id]?.solo) !== Boolean(b.tracks?.[id]?.solo));
  // A track's own tools hear its stem and nothing of its fader; a key is taken after the fader of its source.
  const changed = new Set();
  for (const id of ids) {
    const group = [...groups.get(id)];
    const alone = group.length === 1;
    if (group.some((other) => stem(other) || differs(liveOf(a.tracks?.[other]), liveOf(b.tracks?.[other])))
      || (!alone && (soloed || group.some((other) => differs(a.tracks?.[other], b.tracks?.[other]))))) changed.add(id);
  }
  const passes = [];
  if (changed.size) passes.push({ song: part(b, changed, [], false), ids: changed, returns: new Set() });
  // Everything that reaches a return or the master: faders, sends and whatever a track sounds like.
  const sends = (song, id, bus) => [song.tracks?.[id]?.sends?.[bus], song.tracks?.[id]?.automation?.sends?.[bus]];
  const feeds = (bus) => ids.filter((id) => sends(b, id, bus).some((value) => value !== undefined) || sends(a, id, bus).some((value) => value !== undefined));
  const measured = (prefix) => lanes.some((lane) => lane.name.startsWith(prefix));
  const tools = (chain) => (Array.isArray(chain) ? chain.slice(liveStart(chain)) : []);
  const master = measured('master') || Boolean(b.master?.sidechain?.key_track) || differs(tools(a.master?.fx), tools(b.master?.fx));
  const keyedFrom = (bus) => keys(tools(b.returns[bus].chain));
  const trackMoved = (id) => changed.has(id) || differs(a.tracks?.[id], b.tracks?.[id]) || soloed;
  const returnMoved = (name, seen = new Set()) => {
    if (!name || seen.has(name)) return false;
    seen.add(name);
    if (differs(a.returns?.[name], b.returns?.[name]) || before.stems.get('return:' + name) !== after.stems.get('return:' + name)) return true;
    if (feeds(name).some(trackMoved)) return true;
    return Boolean(b.returns?.[name]) && keyedFrom(name).some((source) => (source.return ? returnMoved(source.return, seen) : trackMoved(source.track)));
  };
  const returns = Object.keys(b.returns || {}).filter((bus) => {
    if (differs(a.returns?.[bus], b.returns?.[bus])) return tools(b.returns[bus].chain).length > 0;
    if (!measured('return:' + bus + '/')) return false;
    if (before.stems.get('return:' + bus) !== after.stems.get('return:' + bus)) return true;
    const sources = keyedFrom(bus);
    if (sources.some((source) => source.return && returnMoved(source.return))) return true;
    const heard = [...feeds(bus), ...sources.map((source) => source.track)];
    return heard.some(trackMoved);
  });
  if (master) passes.push({ song: b, ids: new Set(ids), returns: new Set(Object.keys(b.returns || {})), master: true });
  else if (returns.length) {
    const sources = returns.flatMap(keyedFrom);
    // A return as a key brings its own senders with it: the whole song has them all.
    if (sources.some((source) => source.return)) return null;
    // A pass holds everything its tools are keyed from, or the core refuses it.
    const senders = new Set([...returns.flatMap(feeds), ...sources.map((source) => source.track)].flatMap((id) => [...(groups.get(id) || [])]));
    passes.push({ song: part(b, senders, returns, false), ids: senders, returns: new Set(returns) });
  }
  return passes;
}

// The recordings the stages that run live name. The core keeps exactly those after a load.
function namedSounds(song) {
  const chains = [...Object.values(song.tracks || {}).map((t) => t.fx), ...Object.values(song.returns || {}).map((r) => r.chain), song.master && song.master.fx];
  return new Set(chains.flatMap((chain) => (Array.isArray(chain) ? chain.slice(liveStart(chain)).map((stage) => stage && stage.file) : [])));
}

const sounds = new Map();

// [name, samples] for every recording the render converted; files are the
// same floats the export hands its core.
export async function loadSounds(files, url) {
  return Promise.all(Object.entries(files || {}).map(async ([name, file]) => {
    if (!sounds.has(file)) {
      const response = await fetch(url(file));
      if (!response.ok) throw new Error('The sound ' + name + ' could not be loaded.');
      sounds.set(file, new Float32Array(await response.arrayBuffer()));
    }
    return [name, sounds.get(file), file];
  }));
}

let bytes = null;
let fetching = null;

// Whether the engine has arrived, so a song that can do without it need not wait.
export const coreAtHand = () => Boolean(bytes);

export function coreBytes() {
  if (!fetching) {
    fetching = (async () => {
      const response = await fetch(PATH);
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error((payload && payload.error && payload.error.message) || 'The sound engine could not be loaded.');
      }
      bytes = await response.arrayBuffer();
      return bytes;
    })();
    fetching.catch(() => {
      fetching = null;
    });
  }
  return fetching;
}

export class CoreMix {
  // ids are the tracks with a stem; returns the returns whose sound a plug-in made, printed by the render.
  static async create(ctx, ids, returns = []) {
    const wasm = await coreBytes();
    await ctx.audioWorklet.addModule(MODULE);
    return new CoreMix(ctx, ids, returns, wasm);
  }

  constructor(ctx, ids, returns, wasm) {
    this.wasm = wasm;
    this.context = ctx;
    this.rate = ctx.sampleRate;
    this.ids = ids;
    this.returns = returns;
    this.index = new Map(ids.map((id, i) => [id, i]));
    // One output per track after its tools, then the core's master.
    this.masterOutput = ids.length;
    this.needsMeasuring = false;
    this.layout = null;
    this.loaded = '';
    this.files = '';
    this.recordings = [];
    // Name to file of the recordings the audio thread's core holds.
    this.held = new Map();
    this.sequence = 0;
    this.waiting = new Map();
    this.faders = new Map();
    // The measuring worker while a pass runs, and the pass it is on.
    this.worker = null;
    this.job = 0;
    this.measureKey = '';
    this.measuring = Promise.resolve();
    // The measurement under way, if any.
    this.busy = null;
    // Where the values in use came from: 'kept' or 'measured'.
    this.levelsFrom = null;
    // The song, stems and values of the last complete measurement, for measuring only what changes after it.
    this.known = null;
    // Set by Live: the song time heard now, in seconds.
    this.position = null;
    // Set by Live: how often sound was lost so far.
    this.lost = null;
    this.restMs = REST_MS;
    // Called with a plain reason when a tool was bypassed or the engine failed.
    this.onProblem = null;
    this.onMeters = null;
    this.node = new AudioWorkletNode(ctx, CORE_PROCESSOR, {
      numberOfInputs: ids.length + returns.length,
      numberOfOutputs: ids.length + 1,
      outputChannelCount: new Array(ids.length + 1).fill(2),
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { bytes: wasm, ids, returns },
    });
    this.node.port.onmessage = (event) => this.receive(event.data);
    this.node.onprocessorerror = () => this.problem('The sound engine stopped. Reload Studio.');
    // Workers that run tracks' tools ahead of the playhead; null where they cannot.
    this.lanes = Lanes.create(this, wasm);
    this.weighedCost = false;
  }

  // The song plays its whole mix here: faders, sends, returns, side-chain and master.
  get whole() {
    return Boolean(this.layout && this.layout.whole_mix);
  }

  // Delay from a voice to what the core puts out, in seconds.
  get latency() {
    if (!this.layout) return 0;
    return (this.whole ? this.layout.latency : this.layout.stem_latency) / this.rate;
  }

  returnInput(name) {
    const at = this.returns.indexOf(name);
    return at < 0 ? -1 : this.ids.length + at;
  }

  problem(reason) {
    if (this.onProblem) this.onProblem(reason);
  }

  receive(message) {
    if (message.type === 'errors') {
      if (message.errors.length) this.problem('A built-in tool produced a bad number and was bypassed: ' + message.errors.map((e) => e.name).join(', ') + '.');
    } else if (message.type === 'meters') {
      if (this.onMeters) this.onMeters(message.values, this.layout);
    } else if (message.type === 'late') {
      this.onLate?.((message.blocks * 128) / this.rate);
    } else {
      const waiting = this.waiting.get(message.id);
      if (waiting) {
        this.waiting.delete(message.id);
        if (message.type === 'failed') waiting.reject(new Error(message.reason));
        else waiting.resolve(message);
      } else if (message.type === 'failed') {
        this.problem(message.reason);
      }
    }
  }

  ask(message) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.node.port.postMessage({ ...message, id });
    });
  }

  // Loads the song as it is now; the running state carries over.
  async load(song, recordings = []) {
    const text = JSON.stringify(song);
    const files = recordings.map((r) => r[2]).join('|');
    if (text === this.loaded && files === this.files) return;
    const given = recordings.map((r) => [r[0], r[1]]);
    // Only what the core does not hold is sent: copying a long response on every edit takes the sound
    // thread's time.
    const unheld = recordings.filter((r) => this.held.get(r[0]) !== r[2]).map((r) => [r[0], r[1]]);
    let answer;
    try {
      answer = await this.ask({ type: 'load', song, sounds: unheld });
    } catch (error) {
      if (unheld.length === given.length) throw error;
      answer = await this.ask({ type: 'load', song, sounds: given });
    }
    const named = namedSounds(song);
    this.held = new Map(recordings.filter((r) => named.has(r[0])).map((r) => [r[0], r[2]]));
    this.files = files;
    this.recordings = given;
    this.layout = answer.layout;
    this.needsMeasuring = Boolean(answer.needs);
    this.loaded = text;
    this.faders.clear();
    const needsWeigh = Boolean(this.lanes && this.lanes.active && !this.lanes.forced && !this.weighedCost);
    const measured = this.lanes?.plan(song, this.ids, recordings);
    // Before anything plays, the first measurement is waited for, so a heavy song starts with its workers;
    // later stopped edits re-measure in the background instead of stalling the UI and save queue.
    if (measured && !this.started && needsWeigh && this.lanes.groups().length) {
      this.weighedCost = true;
      await Promise.race([measured, new Promise((resolve) => setTimeout(resolve, WEIGH_WAIT_MS))]);
    }
    this.warm();
  }

  // The engine's code for a tool is made ready the first time it runs, which on the sound thread can take
  // longer than a block lasts. One pass over noise beside it, thrown away, has it ready before a switch.
  warm() {
    if (this.warmed || typeof Worker !== 'function') return;
    this.warmed = true;
    const worker = new Worker('/core-measure.js', { type: 'module' });
    const end = () => worker.terminate();
    worker.onmessage = end;
    worker.onerror = end;
    worker.postMessage({ type: 'warm', bytes: this.wasm, song: JSON.parse(this.loaded), ids: this.ids, returns: this.returns, sounds: this.recordings });
  }

  // Starts the song at frame offset when the context reaches frame at.
  transport(at, offset, loop) {
    this.node.port.postMessage({ type: 'transport', at, offset, loop, ...this.lanes?.transport(offset, loop) });
    this.started = { at, offset, loop };
  }

  stop() {
    this.node.port.postMessage({ type: 'stop' });
    this.started = null;
    this.lanes?.stop();
  }

  // A knob move on one tool, heard at once.
  set(track, tool, control, value) {
    const found = this.layout && this.layout.tools.find((t) => t.name === 'track:' + track + '/' + tool);
    if (found) this.node.port.postMessage({ type: 'set', node: found.node, name: control, value });
    if (found) this.lanes?.set(track, tool, control, value);
  }

  // Preview only, until Stop or the next load: hear what one tool changes, or
  // with no tool what the track's whole chain changes, and nothing else.
  listen(track, tool, on) {
    const found = tool && this.layout && this.layout.tools.find((t) => t.name === 'track:' + track + '/' + tool);
    if (tool && !found) return;
    // What a tool changes is taken out of the sound where the tool runs: here.
    this.lanes?.listening(track, on);
    this.node.port.postMessage({ type: 'listen', track, node: found ? found.node : null, on });
  }

  // The fader the page applies behind the core, so keys taken after it hear the same.
  // read bit 1 keeps the song's volume automation, bit 2 its pan automation.
  fader(track, gain_db, pan, on, read = 3) {
    const value = gain_db + '|' + pan + '|' + on + '|' + read;
    if (this.faders.get(track) === value) return;
    this.faders.set(track, value);
    this.node.port.postMessage({ type: 'fader', track, gain_db, pan, on, read });
    this.lanes?.fader(track, gain_db, pan, on, read);
  }

  // Gets the automatic values when a tool keeps any and the song or a stem
  // changed: those kept beside the song, else from a pass over the whole song
  // with the stems Live plays. Resolves when they are in use, or after a short
  // wait while the pass goes on. `store` finds and keeps them.
  measure(buffers, revision, store) {
    // A new print of the same song is a new stem, so the stems are told apart too.
    const stems = [...this.ids, ...this.returns.map((name) => 'return:' + name)].map((id) => stemNumber(buffers.get(id)));
    const song = revision + '|' + this.files + '|' + this.loaded;
    const key = song + '|' + stems.join();
    if (key !== this.measureKey) {
      const under = this.busy?.key === this.measureKey && this.busy.song === song ? this.busy : null;
      // A print does not wait for its levels, whether the pass starts again now or after this one.
      if (under && performance.now() - under.since > RESTART_MS) {
        under.newer = true;
        return Promise.resolve();
      }
      this.measureKey = key;
      this.endMeasure();
      const busy = { key, song, since: under?.since ?? performance.now() };
      this.busy = busy;
      this.measuring = (this.needsMeasuring ? this.values(buffers, store, key) : Promise.resolve()).finally(() => {
        if (this.busy !== busy) return undefined;
        this.busy = null;
        const still = busy.key === this.measureKey && busy.song === revision + '|' + this.files + '|' + this.loaded;
        return busy.newer && still ? this.measure(buffers, revision, store) : undefined;
      });
      if (under) return Promise.resolve();
    }
    return Promise.race([this.measuring, new Promise((resolve) => setTimeout(resolve, MEASURE_WAIT_MS))]);
  }

  async values(buffers, store, key) {
    const song = JSON.parse(this.loaded);
    const now = { song, files: this.files, stems: new Map([...this.ids, ...this.returns.map((name) => 'return:' + name)].map((id) => [id, buffers.get(id)])) };
    // Without the store the song is simply measured.
    const kept = store ? await store.find(song).catch(() => null) : null;
    if (key !== this.measureKey) return;
    if (kept) {
      try {
        await this.take(kept, key);
        this.levelsFrom = 'kept';
        if (key === this.measureKey) this.known = { ...now, values: kept };
        return;
      } catch (error) {
        console.warn('The kept levels do not fit this song:', error.message);
      }
    }
    if (key !== this.measureKey) return;
    const done = (values) => {
      this.levelsFrom = 'measured';
      this.known = { ...now, values };
      if (store) store.keep(song, values).catch((error) => console.warn('The levels could not be kept:', error.message));
    };
    const measuredBefore = this.known && this.known.files === now.files ? this.known.values : null;
    const passes = measuredBefore ? remeasure(this.known, now, measuredBefore.lanes) : null;
    const covers = (pass, name) => (name.startsWith('track:') ? pass.ids.has(name.slice(6, name.lastIndexOf('/'))) : name.startsWith('return:') ? pass.returns.has(name.slice(7, name.lastIndexOf('/'))) : Boolean(pass.master));
    // Asked of the first pass: values for the stretch being played, ahead of the rest. They are only
    // heard: neither kept nor taken for measured.
    const early = () => ({
      at: Math.round((this.position?.() ?? 0) * this.rate),
      song,
      ids: this.ids,
      returns: this.returns,
      base: measuredBefore,
      // Which of the values in use the passes leave alone, as the start of their names.
      kept: passes && [
        ...this.ids.filter((id) => !passes.some((pass) => pass.ids.has(id))).map((id) => 'track:' + id + '/'),
        ...Object.keys(song.returns || {}).filter((name) => !passes.some((pass) => pass.returns.has(name))).map((name) => 'return:' + name + '/'),
        ...(passes.some((pass) => pass.master) ? [] : ['master/']),
      ],
    });
    if (!passes) {
      await this.pass(buffers, async (values) => {
        await this.take(values, key);
        done(values);
      }, undefined, early());
      return;
    }
    // What is in use for tools the change did not reach stays; the rest is replaced, pass by pass.
    const there = new Set(this.layout.tools.map((tool) => tool.name));
    const lanes = new Map(this.known.values.lanes.filter((lane) => there.has(lane.name)).map((lane) => [lane.name + '#' + lane.lane, lane]));
    let { peaks = [], hop } = this.known.values;
    for (let i = 0; i < passes.length; i += 1) {
      let got = null;
      const ran = await this.pass(buffers, async (values) => { got = values; }, passes[i], i ? undefined : early());
      // A pass that failed measured nothing: what is in use stays, and is not kept as the song's levels.
      if (key !== this.measureKey || ran === false) return;
      for (const lane of got?.lanes ?? []) lanes.set(lane.name + '#' + lane.lane, lane);
      if (got) {
        hop = got.hop;
        if (passes[i].master) peaks = got.peaks;
      }
      // Values still waiting for a later pass are not put back over the running estimate.
      const later = passes.slice(i + 1);
      const ready = [...lanes.values()].filter((lane) => !later.some((pass) => covers(pass, lane.name)));
      await this.take({ hop, lanes: ready, peaks: later.some((pass) => pass.master) ? [] : peaks }, key);
      if (key !== this.measureKey) return;
    }
    done({ hop, lanes: [...lanes.values()], peaks });
  }

  // Hands stored values to the audio thread one tool at a time, so that reading
  // them never holds up a block for long.
  async take(values, key) {
    if (key === this.measureKey) this.lanes?.levels(values);
    const tools = new Map();
    for (const lane of values.lanes) {
      if (!tools.has(lane.name)) tools.set(lane.name, []);
      tools.get(lane.name).push({ ...lane, corr: Float64Array.from(lane.corr), input: Float64Array.from(lane.input) });
    }
    let peaks = values.peaks;
    for (const lanes of tools.size ? tools.values() : [[]]) {
      if (key !== this.measureKey) return;
      await this.ask({ type: 'lanes', lanes: { hop: values.hop, lanes, peaks } });
      peaks = [];
    }
  }

  // One measuring pass over the loaded song, or over the part of it that only names. With `peek`, values of
  // the stretch around the playhead are put in use first.
  pass(buffers, use, only, peek) {
    return new Promise((resolve) => {
      const ids = only ? this.ids.filter((id) => only.ids.has(id)) : this.ids;
      const returns = only ? this.returns.filter((name) => only.returns.has(name)) : this.returns;
      const stems = [...ids, ...returns.map((name) => 'return:' + name)].map((id) => buffers.get(id));
      // As long as the pass over the whole song, so that the values are the same ones.
      const length = [...this.ids, ...this.returns.map((name) => 'return:' + name)].reduce((most, id) => Math.max(most, buffers.get(id)?.length ?? 0), 0);
      const worker = (measurer ||= new Worker('/core-measure.js', { type: 'module' }));
      const job = ++lastJob;
      this.worker = worker;
      this.job = job;
      this.endWait = resolve;
      const current = () => worker === this.worker && job === this.job;
      const key = this.measureKey;
      // The early values are all in use before the final ones follow them.
      let heard = Promise.resolve();
      const failed = (reason) => {
        if (!current()) return;
        worker.terminate();
        if (measurer === worker) measurer = null;
        resolve(false);
        this.endMeasure();
        this.problem('The automatic levels could not be measured: ' + reason);
      };
      worker.onerror = (event) => failed(event.message || 'the measuring pass stopped');
      let lost = this.lost ? this.lost() : 0;
      worker.onmessage = async (event) => {
        const message = event.data;
        if (!current() || (message.job !== undefined && message.job !== job)) return;
        if (message.type === 'need') {
          // Measuring must not take time from playing.
          while (this.lost && this.lost() !== lost) {
            lost = this.lost();
            await new Promise((rested) => setTimeout(rested, this.restMs));
            if (!current()) return;
          }
          const { frame, frames } = message;
          const asked = message.ids ? message.ids.map((id) => buffers.get(id)) : stems;
          let pieces;
          try {
            pieces = await Promise.all(asked.map((buffer) => {
              if (!buffer) return buffer;
              if (buffer.stream) return buffer.read(frame, frames);
              return [0, 1].map((c) => buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1)).slice(frame, frame + frames));
            }));
          } catch (error) {
            failed(error.message);
            return;
          }
          if (!current()) return;
          worker.postMessage({ type: 'piece', job: message.job, req: message.req, pieces }, pieces.flatMap((p) => (p ? [p[0].buffer, p[1].buffer] : [])));
        } else if (message.type === 'part') {
          heard = this.take(message.lanes, key).catch((error) => console.warn('The early levels do not fit this song:', error.message));
        } else if (message.type === 'done') {
          try {
            await heard;
            if (message.lanes) await use(message.lanes);
            if (current()) this.endMeasure();
          } catch (error) {
            failed(error.message);
          }
        } else {
          failed(message.reason);
        }
      };
      const all = [...this.ids, ...this.returns.map((name) => 'return:' + name)];
      worker.postMessage({ type: 'start', job, bytes: this.wasm, song: only ? only.song : JSON.parse(this.loaded), ids, returns, length, sounds: this.recordings, stems: Object.fromEntries(all.map((id) => [id, stemNumber(buffers.get(id))])), peek });
    });
  }

  endMeasure() {
    if (this.worker) {
      this.worker.postMessage({ type: 'stop' });
      this.worker.onmessage = null;
      this.worker.onerror = null;
    }
    this.worker = null;
    if (this.endWait) this.endWait();
    this.endWait = null;
  }

  destroy() {
    this.measureKey = null;
    this.endMeasure();
    for (const waiting of this.waiting.values()) waiting.reject(new Error('The song changed.'));
    this.waiting.clear();
    this.onProblem = null;
    this.lanes?.destroy();
    this.node.port.postMessage({ type: 'stop' });
    this.node.disconnect();
  }
}
