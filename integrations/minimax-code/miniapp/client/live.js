import { state, enc, clamp, trackIds, liveFits, liveBytes, LIMITS, loopBounds, fileStart, setStatus } from '/state.js';
import { LATE_LEAD, Stem, StreamVoice, startOnTime } from '/stream.js';
import { notePreview } from '/preview.js';
import { postJson } from '/api.js';
import { LIVE_LIMITER, latencyFrames } from '/live-limiter.js';
import { ceilingOnly, ceilingPad, ownCeiling } from '/ceiling.js';
import { CoreMix, coreAtHand, coreBytes, hasNative, loadSounds, withNotes } from '/core-live.js';
import { clipStems, drafting } from '/clip/live.js';
import { Returns } from '/live-returns.js';
import { look } from '/heard.js';

export let meterData = null;

const METER_FFT_SIZE = 1024;
const CLIP_THRESHOLD = 0.999;
const HOLD_MS = 1400;
const HOLD_FALL_DB_PER_SECOND = 24;
const AUTO_APPLY_MS = 33;
const CORE_DOWN = 'Live mix can’t run the built-in tools, so only the engine master plays: ';
// The core runs at this rate, so Live does too.
const RATE = 48000;
// Buffers of returns with plug-in effects, as the render printed them, are kept under this name.
const RETURN = 'return:';
const isReturn = (id) => id.startsWith(RETURN);
// The browser schedules in seconds. A frame that doesn't survive the trip there and back would start a
// fraction of a sample off and be interpolated, so the next one that does is taken.
const wholeFrame = (frame, rate, step) => {
  while ((frame / rate) * rate !== frame) frame += step;
  return frame;
};
// How often voices read in pieces schedule further ahead.
const STREAM_MS = 200;
// Their first buffers are made at Play, one stem after the other, which takes
// longer than the usual lead on a busy computer: the last stems came late.
const STREAM_LEAD_S = 0.25;
// Where only workers feed the core, a start still leaves it time to run its returns and master.
const LANE_LEAD_S = 0.12;
// The switch off the render file starts every voice and tool at once. A gap then, which a fully loaded computer
// can still have, is counted, and says nothing about the computer being too slow for the song.
const SWITCH_GRACE_MS = 3000;
// Readings of the render file's clock that are kept, and how far one may lie from their middle before the
// file is taken to have jumped.
const READINGS = 9;
const READING_JUMP_S = 0.05;
const middle = (readings) => readings.map((item) => item.value).sort((a, b) => a - b)[readings.length >> 1];
const LATE = 'Live fell behind: a piece of audio arrived too late and was skipped.';
const MISSED = 'Live fell behind: the computer could not keep up, and some sound was missed.';
// How often Live asks whether the sound kept up, and the least lag that counts
// where only the clocks can tell.
const WATCH_MS = 500;
const CLOCK_GAP_S = 0.05;
const MONITOR_MODULE = '/live-limiter.js';
const CEILING_DOWN = 'Live mix plays without the song’s ceiling, which the export keeps: ';
const MONITOR_DOWN = 'Live mix needs its output limiter, which could not run in this browser, so only the engine master plays.';
// A track that switches its audio while the transport runs switches this far
// ahead of the audio clock, with this long a crossfade, so the switch is
// scheduled before it is due.
const SWAP_LEAD_S = 0.1;
const SWAP_FADE_S = 0.01;
// A preview handover is timed on the audio clock once its voices exist: a frame this far ahead is
// chosen, this much lead must be left on it at the commit, and after this many misses the handover
// waits this long before it is tried again. The old voice keeps playing until a handover commits.
const PREVIEW_LEAD_S = 0.04;
const PREVIEW_GUARD_S = 0.012;
const PREVIEW_TRIES = 3;
const PREVIEW_DEFER_MS = 150;

// Buffers belong to one song and render tag: a switch must never mix them.
const sourceKey = () => state.songId + '|' + state.tag;

let automationSource = null;
let automationTimer = null;

const meterState = new Map();

const COMPARE_CHUNK = 1 << 20;

const yieldToPage = () =>
  globalThis.scheduler && typeof globalThis.scheduler.yield === 'function' ? globalThis.scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0));

// Bit-identical audio: a re-render that left a track unchanged keeps its voice.
// Long stems are compared in slices so the page stays responsive.
async function sameAudio(a, b) {
  if (a === b) return true;
  // A file in the render cache is named after its content.
  if (a && b && (a.stream || b.stream)) return Boolean(a.stream && b.stream && a.name === b.name);
  if (!a || !b || typeof a.getChannelData !== 'function' || typeof b.getChannelData !== 'function') return false;
  if (a.length !== b.length || a.numberOfChannels !== b.numberOfChannels || a.sampleRate !== b.sampleRate) return false;
  for (let channel = 0; channel < a.numberOfChannels; channel += 1) {
    const x = a.getChannelData(channel);
    const y = b.getChannelData(channel);
    const p = new Int32Array(x.buffer, x.byteOffset, x.length);
    const q = new Int32Array(y.buffer, y.byteOffset, y.length);
    for (let start = 0; start < p.length; start += COMPARE_CHUNK) {
      const end = Math.min(p.length, start + COMPARE_CHUNK);
      for (let i = start; i < end; i += 1) if (p[i] !== q[i]) return false;
      if (end < p.length) await yieldToPage();
    }
  }
  return true;
}

export const live = {
  ctx: null,
  out: null,
  analyser: null,
  // Live monitoring stage: every track strip feeds it, it feeds out.
  monitor: null,
  // Resolves true once the monitor is connected, false when it cannot run.
  monitoring: null,
  // Where the render file stands against the audio clock, read while it plays.
  readings: [],
  // When the graph last took over from the file.
  switchedAt: -Infinity,
  // What the last complete load was made from.
  loadedAs: '',
  loadedRaw: null,
  // Called when the monitor fails after it was connected.
  onMonitorDown: null,
  buffers: new Map(),
  key: '',
  // Bumped when a new render lands; a load that started earlier never stores its answers.
  revision: 0,
  // Tracks to read again past the server's cached lookup, until one read succeeds.
  stale: new Set(),
  voices: [],
  // Track id to the node an older effect being moved plays through, and the print it takes.
  inserts: new Map(),
  // Those whose print is on its way or in place.
  released: new Set(),
  startedAt: 0,
  offset: 0,
  running: false,
  bounds: null,
  // Counts stops, so a jump that waits for audio knows when it is out of date.
  turn: 0,
  priming: false,
  streamTimer: null,
  // Times sound was lost while playing: pieces that came too late, and gaps
  // where the sound thread fell behind, with the seconds those gaps took.
  dropouts: 0,
  latePieces: 0,
  missed: 0,
  watch: null,
  // The engine core, one lasting strip per track behind it, and one gain per printed return before it.
  core: null,
  coreStrips: new Map(),
  returnGains: new Map(),
  // Behind the core: the tracks' strips, or the core's own master when the whole mix runs in it.
  trackBus: null,
  masterBus: null,
  coreTask: Promise.resolve(),
  // The song whose master tools Live leaves out, for as long as the person has "Through the master" off.
  pastMaster: '',

  throughMaster() {
    return this.pastMaster !== state.songId;
  },

  // Never saved, and the export is untouched. Live's core is given the song without them.
  async setThroughMaster(on) {
    this.pastMaster = on ? '' : state.songId;
    if (this.ctx && this.core) await this.useCore(sourceKey());
    this.onThrough?.();
  },

  heard(song) {
    const tools = song?.master?.fx;
    if (this.throughMaster() || !tools?.length || !tools.every((stage) => String(stage.fx).startsWith('paw:'))) return song;
    return { ...song, master: { ...song.master, fx: [], mix: 'core' } };
  },

  // Players outside the audio graph, which take the listening volume themselves.
  players: new Set(),

  setVolume(value) {
    this.volume = value;
    for (const player of this.players) player.volume = value;
    this.listen?.gain.setTargetAtTime(value, this.ctx.currentTime, 0.015);
  },

  async ensure() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      // Twice the usual buffer: with the usual one a busy computer lost sound while a control was dragged.
      this.ctx = new Ctx({ sampleRate: RATE, latencyHint: 0.02 });
      this.out = this.ctx.createGain();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      meterData = new Float32Array(this.analyser.fftSize);
      this.out.connect(this.analyser);
      // The listening volume is the last stage: meters, renders and exports are all before it.
      this.listen = this.ctx.createGain();
      this.listen.gain.value = this.volume ?? 1;
      this.analyser.connect(this.listen);
      this.listen.connect(this.ctx.destination);
      this.monitoring = this.connectMonitor(this.ctx);
    }
    if (this.ctx.state !== 'running') await this.ctx.resume();
  },

  // The Live mix plays only through 6 dB of headroom into a -1 dBTP true-peak
  // limiter. The engine master and comparisons connect to out directly.
  async connectMonitor(ctx) {
    try {
      await ctx.audioWorklet.addModule(MONITOR_MODULE);
      const node = new AudioWorkletNode(ctx, LIVE_LIMITER, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
      node.onprocessorerror = () => this.monitorFailed();
      if (node.port) node.port.onmessage = ({ data }) => {
        if (data.type === 'ceiling') {
          this.ceilingLatency = data.latency;
          // The level ahead of the limiter no longer holds the fader, or holds it again.
          this.onThrough?.();
        }
        else if (data.type === 'failed') setStatus(CEILING_DOWN + data.reason, true);
      };
      this.ceilingSent = '';
      this.ceilingLatency = 0;
      node.connect(this.out);
      this.monitor = node;
      this.limiter = node;
      return true;
    } catch {
      return false;
    }
  },

  // Whether the output stage's effects apply the master fader, ahead of a maximizer.
  faderInChain: false,

  // The gain ahead of the limiter in dB, or null for Live's own headroom.
  setLevel(db) {
    const port = this.limiter?.port;
    if (!port || this.levelSet === db) return;
    this.levelSet = db;
    port.postMessage({ type: 'level', gain: db === null ? null : Math.fround(Math.pow(10, db / 20)) });
  },

  // The output stage's share of what is heard, going from one value to the other at context time 'at'.
  fade(from, to, at = 0, seconds = 0) {
    this.limiter?.port?.postMessage({ type: 'fade', from, to, at: Math.round(at * this.ctx.sampleRate), length: Math.round(seconds * this.ctx.sampleRate) });
  },

  // A failed processor outputs silence; Live stays off until the page reloads.
  monitorFailed() {
    this.monitor = null;
    this.monitoring = Promise.resolve(false);
    state.liveOk = false;
    state.liveNote = MONITOR_DOWN;
    setStatus(MONITOR_DOWN, true);
    if (this.onMonitorDown) this.onMonitorDown();
  },

  async load() {
    if (!state.raw) return false;
    if (!liveFits()) return false;
    const key = sourceKey();
    // A song or render switch drops every buffer decoded for the previous one.
    if (this.key !== key) {
      this.buffers.clear();
      this.rack.clear();
      this.key = key;
    }
    const stems = () => [
      ...trackIds().filter((id) => state.raw.tracks[id] && state.raw.tracks[id].raw),
      ...Object.keys(state.raw.returns || {}).map((name) => RETURN + name),
    ];
    let ids = stems();
    await this.ensure();
    if (key !== sourceKey()) return false;
    // Fetched beside the stems, which take far longer.
    coreBytes().catch(() => {});
    const asked = this.rack.ask(key);
    if (!(await this.monitoring)) {
      state.liveOk = false;
      state.liveNote = MONITOR_DOWN;
      return false;
    }
    for (;;) {
      if (key !== sourceKey()) return false;
      // While a new render's track list is loading, the previous list still holds.
      if (state.raw) ids = stems();
      const revision = this.revision;
      await Promise.all(
        ids.map(async (id) => {
          const recheck = this.stale.has(id);
          if (this.buffers.has(id) && !recheck) return;
          const what = isReturn(id) ? '&kind=raw_return&name=' + enc(id.slice(RETURN.length)) : '&kind=raw&name=' + enc(id);
          // The file is named: a track printed since the render plays that print.
          const file = isReturn(id) ? state.raw.returns[id.slice(RETURN.length)] : state.raw.tracks[id].raw;
          const url = '/api/audio?id=' + enc(state.songId) + '&tag=' + enc(state.tag || 'studio') + what + '&file=' + enc(file) + (recheck ? '&fresh=1' : '');
          let buffer;
          if (liveBytes() > LIMITS.stream) {
            buffer = await Stem.open(url, file, this.ctx.sampleRate);
          } else {
            const res = await fetch(url);
            if (!res.ok) return;
            buffer = await this.ctx.decodeAudioData(await res.arrayBuffer());
          }
          // A response that lands after a switch or a newer render belongs to an older one.
          if (key !== sourceKey() || revision !== this.revision) return;
          const same = await sameAudio(this.buffers.get(id), buffer);
          if (key !== sourceKey() || revision !== this.revision) return;
          this.stale.delete(id);
          if (!same) this.buffers.set(id, buffer);
        }),
      );
      if (key !== sourceKey()) return false;
      // Edited clips replace their rendered stem; one no longer edited is read again.
      if (!(await clipStems(this, () => key === sourceKey() && revision === this.revision))) continue;
      if (key !== sourceKey()) return false;
      if (revision === this.revision) {
        for (const id of [...this.buffers.keys()]) if (!ids.includes(id)) this.buffers.delete(id);
        const ready = await this.useCore(key);
        if (key !== sourceKey() || !ready) return false;
        await this.prepareMaster?.();
        if (revision === this.revision) {
          await this.rack.sync(key, asked ?? undefined);
          if (key !== sourceKey()) return false;
          this.loadedRaw = state.raw;
          this.loadedAs = this.loadStamp();
          return true;
        }
      }
    }
  },

  // Brings the core in step with the song and its stems: one at a time, so two
  // loads never build two.
  useCore(key) {
    const task = this.coreTask.then(async () => {
      const ready = await this.syncCore(key);
      if (ready && key === sourceKey()) await this.holdCeiling(key);
      return ready;
    });
    this.coreTask = task.catch(() => {});
    return task;
  },

  // The automatic levels kept beside the song, for Live and the export alike.
  // They are named after the stems Live plays, as the render lists them.
  levelStore() {
    const { raw, songId: id } = state;
    if (!raw) return null;
    const stems = [
      ...Object.entries(raw.tracks || {}).map(([name, track]) => ['track', name, track.raw]),
      ...Object.entries(raw.returns || {}).map(([name, file]) => ['return', name, file]),
    ].filter(([, , file]) => file);
    const ask = (data, lanes) => postJson('/api/levels', { id, data, stems, ...(lanes ? { lanes } : {}) });
    return { find: async (song) => (await ask(song)).lanes, keep: (song, lanes) => ask(song, lanes) };
  },

  // The output stage ends the mix with the song's own ceiling where the core does not, and does not limit
  // a second time behind either.
  async holdCeiling(key) {
    const port = this.monitor?.port;
    const song = state.song && state.song.song;
    if (!port || !song) return;
    const whole = Boolean(this.core?.whole);
    const only = whole ? null : ceilingOnly(this.heard(song));
    const behind = whole || only ? ownCeiling(song) : null;
    const sent = JSON.stringify([behind, only]);
    if (sent === this.ceilingSent) return;
    try {
      const bytes = only ? await coreBytes() : null;
      if (key !== sourceKey()) return;
      port.postMessage({ type: 'ceiling', behind, song: only, bytes });
      this.ceilingSent = sent;
    } catch (error) {
      setStatus(CEILING_DOWN + error.message, true);
    }
  },

  async syncCore(key) {
    if (key !== sourceKey()) return false;
    const song = state.song && state.song.song;
    const ids = [...this.buffers.keys()].filter((id) => !isReturn(id));
    const returns = [...this.buffers.keys()].filter(isReturn).map((id) => id.slice(RETURN.length));
    if (!song || !ids.length || (!hasNative(song) && !coreAtHand())) {
      this.replaceCore(null);
      return true;
    }
    // A song without built-in tools plays through the core too, so adding the
    // first one does not restart the transport. It can also play without it, and
    // does not wait for it.
    const name = key + '\n' + [...this.buffers.keys()].join('\n');
    try {
      const played = withNotes(this.heard(song), state.raw && state.raw.notes);
      const recordings = await loadSounds(state.raw && state.raw.sounds, (file) => '/api/audio?id=' + enc(state.songId) + '&kind=sound&name=sound&file=' + enc(file));
      if (key !== sourceKey()) return false;
      if (!this.core || this.core.name !== name) {
        const core = await CoreMix.create(this.ctx, ids, returns);
        core.name = name;
        await core.load(played, recordings);
        if (key !== sourceKey()) {
          core.destroy();
          return false;
        }
        core.onProblem = (reason) => setStatus(reason, true);
        core.position = () => this.time();
        core.onLate = (seconds) => this.gap(1, seconds);
        // Without the workers every track needs a voice of its own again.
        if (core.lanes) {
          core.lanes.onFail = () => this.restart();
          core.lanes.source = () => this.buffers;
          core.lanes.restore = (ids) => this.restore(ids);
        }
        core.lost = () => this.dropouts;
        this.replaceCore(core);
      }
      await this.core.load(withNotes(this.heard(state.song.song), state.raw && state.raw.notes), recordings);
      this.route();
      // A drag is heard before it is saved; levels are only measured from saved clips.
      if (!drafting()) await this.core.measure(this.buffers, this.revision, this.levelStore());
      return true;
    } catch (error) {
      if (key !== sourceKey()) return false;
      this.replaceCore(null);
      if (!hasNative(song)) return true;
      state.liveOk = false;
      state.liveNote = CORE_DOWN + error.message;
      setStatus(state.liveNote, true);
      return false;
    }
  },

  // Swaps the core in or out. A running transport starts again through the new route.
  replaceCore(core) {
    if (!core && !this.core) return;
    const running = this.running;
    const at = running ? this.time() : 0;
    if (running) this.stopVoices();
    if (this.core) this.core.destroy();
    for (const strip of this.coreStrips.values()) {
      this.rack.unwire(strip);
      strip.merge.disconnect();
    }
    for (const gain of this.returnGains.values()) gain.disconnect();
    if (this.trackBus) this.trackBus.disconnect();
    if (this.masterBus) this.masterBus.disconnect();
    this.coreStrips.clear();
    this.returnGains.clear();
    this.trackBus = null;
    this.masterBus = null;
    this.core = core;
    if (core) {
      this.trackBus = this.ctx.createGain();
      this.trackBus.connect(this.monitor);
      this.masterBus = this.ctx.createGain();
      this.masterBus.connect(this.monitor);
      core.node.connect(this.masterBus, core.masterOutput);
      for (const [id, index] of core.index) this.coreStrips.set(id, this.lane(core.node, index, this.trackBus));
      for (const name of core.returns) {
        const gain = this.ctx.createGain();
        gain.connect(core.node, 0, core.returnInput(name));
        this.returnGains.set(name, gain);
      }
      this.route();
    }
    if (running) this.startVoices(at);
  },

  // What is heard behind the core: the tracks' own strips, or its master.
  route() {
    if (!this.core) return;
    const whole = this.core.whole;
    this.trackBus.gain.value = whole ? 0 : 1;
    this.masterBus.gain.value = whole ? 1 : 0;
  },

  // A printed return holds every track the render heard, so a solo that leaves
  // some of them out silences it.
  returnLevel(anySolo) {
    if (!anySolo) return 1;
    const rendered = Object.keys(state.render?.receipt?.track_stats || {});
    const heard = [...state.mix].filter(([, item]) => item.solo && !item.mute).map(([id]) => id);
    return rendered.length === heard.length && heard.every((id) => rendered.includes(id)) ? 1 : 0;
  },

  // Meter tap and per-side gains of one track, from output 'index' of 'from' to 'to'.
  lane(from, index, to) {
    const tap = typeof this.ctx.createAnalyser === 'function' ? this.ctx.createAnalyser() : null;
    if (tap) {
      tap.fftSize = METER_FFT_SIZE;
      from.connect(tap, index);
    }
    const split = this.ctx.createChannelSplitter(2);
    const left = this.ctx.createGain();
    const right = this.ctx.createGain();
    const merge = this.ctx.createChannelMerger(2);
    from.connect(split, index);
    split.connect(left, 0);
    split.connect(right, 1);
    left.connect(merge, 0, 0);
    right.connect(merge, 0, 1);
    merge.connect(to);
    return { left, right, merge, tap, samples: tap ? new Float32Array(tap.fftSize) : null };
  },

  // A render was shown: its returns are asked for before the first Play needs them.
  warmReturns() {
    if (state.raw) this.rack.warm(sourceKey());
  },

  // A return's chain or a new bus: asked for again while a Live mix is loaded.
  syncReturns() {
    return this.ctx && this.key === sourceKey() ? this.rack.sync(this.key) : Promise.resolve();
  },

  // Resolves when the returns asked for so far are in.
  returnsReady() {
    return this.rack.task;
  },

  problem(reason) {
    setStatus(reason, true);
  },

  // Delay between a voice and what comes out of the mix, ahead of the output stage.
  delay() {
    return this.core ? this.core.latency : 0;
  },

  // What the song's ceiling in the output stage adds to that, while it is there.
  ceilingDelay() {
    return this.ceilingLatency ? (this.ceilingLatency + (this.ceilingPad ?? 0)) / this.ctx.sampleRate : 0;
  },

  // A new render landed: every stem may be stale. A stem that fails to load
  // keeps its current audio and is read again on the next load.
  recheck() {
    this.revision += 1;
    for (const id of [...this.buffers.keys(), ...trackIds()]) this.stale.add(id);
  },

  // Left and right gain of a track's voice now, or null when the mix has no such track.
  levels(id, anySolo, at) {
    const item = state.mix.get(id);
    if (!item) return null;
    let gainDb = item.gain_db;
    let pan = item.pan;
    if (automationSource) {
      const value = automationSource(id, at);
      if (value && typeof value === 'object') {
        if (Number.isFinite(value.gain_db)) gainDb = value.gain_db;
        if (Number.isFinite(value.pan)) pan = clamp(value.pan, -1, 1);
      }
    }
    const on = !item.mute && (!anySolo || item.solo);
    const gain = on ? Math.pow(10, gainDb / 20) : 0;
    const theta = ((pan + 1) * Math.PI) / 4;
    return [Math.cos(theta) * Math.SQRT2 * gain, Math.sin(theta) * Math.SQRT2 * gain];
  },

  apply() {
    look();
    if (!this.ctx) return;
    const anySolo = [...state.mix.values()].some((item) => item.solo);
    const at = automationSource ? this.time() : 0;
    this.rack.apply(at);
    if (this.core) {
      for (const [id, item] of state.mix) {
        const read = automationSource && automationSource.read ? automationSource.read(id) : 3;
        this.core.fader(id, item.gain_db, item.pan, !item.mute && (!anySolo || item.solo), read);
      }
      for (const gain of this.returnGains.values()) gain.gain.setTargetAtTime(this.returnLevel(anySolo), this.ctx.currentTime, 0.015);
    }
    for (const voice of this.voices) {
      if (voice.key !== sourceKey()) continue;
      const levels = this.levels(voice.id, anySolo, at);
      if (!levels) continue;
      voice.left.gain.setTargetAtTime(levels[0], this.ctx.currentTime, 0.015);
      voice.right.gain.setTargetAtTime(levels[1], this.ctx.currentTime, 0.015);
    }
  },

  // Loads what streamed stems need to play from song time 'offset'. 'starts' false: the transport goes
  // on as it is, and the workers with it.
  prime(offset, starts = true) {
    const rate = this.ctx.sampleRate;
    const bounds = loopBounds();
    const back = bounds && bounds.end > bounds.start ? Math.round(bounds.start * rate) : null;
    const lanes = this.core?.lanes;
    for (const [id, buffer] of this.buffers) lanes?.stem(id, buffer);
    // The stems of tracks the workers run are read there.
    const stems = [...this.buffers].filter(([id, buffer]) => buffer.stream && !lanes?.takes(id)).map(([, buffer]) => buffer);
    const loop = back === null ? null : [back, Math.round(bounds.end * rate)];
    return Promise.all([...stems.map((stem) => stem.ready(Math.round(offset * rate), back)), starts ? lanes?.prime(Math.round(offset * rate), loop) : null]);
  },

  // Whether a start has to wait for audio: stems read in pieces, or tracks the workers run.
  streams() {
    return Boolean(this.core?.lanes?.working) || [...this.buffers.values()].some((buffer) => buffer.stream);
  },

  late(seconds, error) {
    this.dropouts += 1;
    this.latePieces += 1;
    setStatus(error ? 'Live could not read audio: ' + error.message : LATE, Boolean(error));
  },

  // Chrome counts the gaps itself. Elsewhere the audio clock losing ground on
  // the page's clock shows them.
  watchTime() {
    const ctx = this.ctx;
    const counted = Boolean(ctx.playbackStats);
    const read = () => ({
      behind: performance.now() / 1000 - ctx.currentTime,
      under: counted ? ctx.playbackStats.underrunDuration : 0,
      times: counted ? ctx.playbackStats.underrunEvents : 0,
    });
    let from = read();
    let last = from;
    let said = 0;
    const look = () => {
      const now = read();
      if (ctx.state !== 'running') {
        from = now;
        said = 0;
      } else if (counted) {
        // Chrome's underrun time can be many times the sound that was lost: never
        // more than the audio clock has fallen behind the page's since Play.
        const lost = Math.min(now.under - from.under, Math.max(0, now.behind - from.behind) + CLOCK_GAP_S);
        if (now.times > last.times) this.gap(now.times - last.times, Math.max(0, lost - said));
        said = Math.max(said, lost);
      } else if (now.behind - last.behind > CLOCK_GAP_S) {
        this.gap(1, now.behind - last.behind);
      }
      last = now;
    };
    this.watch = { look, timer: setInterval(look, WATCH_MS) };
  },

  gap(times, seconds) {
    if (this.running) this.core?.lanes?.missed();
    this.dropouts += times;
    this.missed += seconds;
    if (performance.now() - this.switchedAt > SWITCH_GRACE_MS) setStatus(MISSED);
  },

  unwatch() {
    if (!this.watch) return;
    clearInterval(this.watch.timer);
    this.watch.look();
    this.watch = null;
  },

  stopVoices() {
    this.turn += 1;
    this.priming = false;
    this.limiter?.port?.postMessage({ type: 'transport', on: false });
    this.unwatch();
    if (this.streamTimer !== null) {
      clearInterval(this.streamTimer);
      this.streamTimer = null;
    }
    stopAutomationTimer();
    if (this.core) this.core.stop();
    this.rack.stop();
    if (this.deferTimer) {
      clearTimeout(this.deferTimer);
      this.deferTimer = null;
    }
    for (const voice of this.voices) {
      try {
        voice.source.stop();
      } catch (error) {
        if (error.name !== 'InvalidStateError') throw error;
      }
      voice.source.disconnect();
      if (!voice.preview) voice.input.disconnect();
      else setTimeout(() => voice.input.disconnect(), 50);
    }
    this.voices = [];
    this.sweep();
  },

  // A track channel: input -> meter tap, and input -> per-side gain -> out.
  // Its gains open at the track's level at song time 'at', before any source
  // connects, so audio never passes at the default gain of 1.
  strip(id, at) {
    // A printed return feeds the core and has no strip of its own.
    if (isReturn(id)) {
      const input = this.ctx.createGain();
      input.connect(this.returnGains.get(id.slice(RETURN.length)));
      return { id, key: this.key, input };
    }
    // Behind the core every track keeps one strip; a voice only feeds the core.
    if (this.core && this.coreStrips.has(id)) {
      const input = this.ctx.createGain();
      input.connect(this.core.node, 0, this.core.index.get(id));
      const { left, right, tap, samples } = this.coreStrips.get(id);
      return { id, key: this.key, input, left, right, tap, samples };
    }
    const input = this.ctx.createGain();
    const tap = typeof this.ctx.createAnalyser === 'function' ? this.ctx.createAnalyser() : null;
    if (tap) {
      tap.fftSize = METER_FFT_SIZE;
      input.connect(tap);
    }
    const split = this.ctx.createChannelSplitter(2);
    const left = this.ctx.createGain();
    const right = this.ctx.createGain();
    const merge = this.ctx.createChannelMerger(2);
    input.connect(split);
    split.connect(left, 0);
    split.connect(right, 1);
    left.connect(merge, 0, 0);
    right.connect(merge, 0, 1);
    const anySolo = [...state.mix.values()].some((item) => item.solo);
    const levels = this.levels(id, anySolo, at);
    if (levels) {
      left.gain.value = levels[0];
      right.gain.value = levels[1];
    }
    merge.connect(this.monitor);
    const voice = { id, key: this.key, input, left, right, merge, tap, samples: tap ? new Float32Array(tap.fftSize) : null };
    this.rack.wire(id, voice, at, true);
    return voice;
  },

  // Edited notes on built-in synth tracks play live in place of the track's
  // render, so a track never sounds twice.
  startPreview(id, when, offset, silent = false) {
    this.core?.lanes?.release(id, 'preview', true, when - this.ctx.currentTime);
    const voice = this.strip(id, offset);
    if (silent) voice.input.gain.value = 0;
    voice.source = notePreview.play(this.ctx, voice.input, id, when, offset, this.bounds);
    voice.preview = true;
    voice.at = when;
    this.voices.push(voice);
    return voice;
  },

  startBuffer(id, buffer, when, offset, exact = false, silent = false) {
    const voice = this.strip(id, offset);
    if (silent) voice.input.gain.value = 0;
    let at = when;
    let to = voice.input;
    const insert = this.inserts.get(id);
    // A worker runs this track's tools: the page only keeps its place in the mix.
    const lanes = this.core?.lanes;
    if (lanes) {
      lanes.release(id, 'preview', false, when - this.ctx.currentTime);
      lanes.release(id, 'insert', insert?.buffer === buffer, when - this.ctx.currentTime);
      if (lanes.takes(id)) {
        lanes.stem(id, buffer);
        voice.source = lanes.voice(buffer);
        voice.stub = true;
        voice.at = at;
        this.voices.push(voice);
        return voice;
      }
    }
    if (insert?.buffer === buffer) {
      insert.node.disconnect();
      insert.node.connect(voice.input);
      insert.node.port.postMessage({ type: 'reset' });
      voice.insert = insert;
      to = insert.node;
    }
    if (buffer.stream) {
      const source = new StreamVoice(this.ctx, buffer, (seconds, error) => this.late(seconds, error));
      if (this.streamTimer === null) {
        this.streamTimer = setInterval(() => {
          for (const playing of this.voices) if (playing.source.pump) playing.source.pump();
        }, STREAM_MS);
      }
      this.loopSource(source, buffer);
      source.connect(to);
      source.start(when, exact ? offset : clamp(offset, 0, Math.max(0, buffer.duration - 0.01)));
      voice.source = source;
    } else {
      ({ source: voice.source, at } = this.startWhole(buffer, to, when, exact ? offset : clamp(offset, 0, Math.max(0, buffer.duration - 0.01))));
    }
    voice.at = at;
    this.voices.push(voice);
    return voice;
  },

  loopSource(source, buffer) {
    if (!this.bounds || this.bounds.end <= this.bounds.start) return;
    const rate = this.ctx.sampleRate;
    const seconds = (at) => wholeFrame(Math.round(at * rate), rate, 1) / rate;
    source.loop = true;
    source.loopStart = seconds(this.bounds.start);
    source.loopEnd = Math.min(seconds(this.bounds.end), buffer.duration);
  },

  // A whole stem that can no longer start on time starts a moment later, with
  // the sample due then, and so stays in step for the rest of the song.
  startWhole(buffer, to, when, offset) {
    const rate = this.ctx.sampleRate;
    let at = when;
    let from = offset;
    for (;;) {
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      this.loopSource(source, buffer);
      if (startOnTime(this.ctx, source, to, at, from)) {
        if (at !== when) this.late(at - when);
        return { source, at };
      }
      const first = Math.round(when * rate);
      const start = Math.round(offset * rate);
      const end = source.loop ? Math.round(source.loopEnd * rate) : Infinity;
      const back = source.loop ? Math.round(source.loopStart * rate) : 0;
      const wrapped = (frame) => (frame >= end ? back + ((frame - back) % (end - back)) : frame);
      const whole = (frame) => (frame / rate) * rate === frame;
      let skip = Math.ceil(this.ctx.currentTime * rate) + LATE_LEAD - first;
      while (!whole(first + skip) || !whole(wrapped(start + skip))) skip += 1;
      at = (first + skip) / rate;
      from = wrapped(start + skip) / rate;
    }
  },

  // The core needs each block's song position: voices start on a block boundary at a whole frame of the song.
  startCore(when, offset) {
    const rate = this.ctx.sampleRate;
    const loop = this.bounds && this.bounds.end > this.bounds.start ? [Math.round(this.bounds.start * rate), Math.round(this.bounds.end * rate)] : null;
    this.core.transport(Math.round(when * rate), Math.round(offset * rate), loop);
    const anySolo = [...state.mix.values()].some((item) => item.solo);
    for (const gain of this.returnGains.values()) {
      gain.gain.cancelScheduledValues(0);
      gain.gain.value = this.returnLevel(anySolo);
    }
    for (const [id, strip] of this.coreStrips) {
      const levels = this.levels(id, anySolo, offset);
      if (!levels) continue;
      strip.left.gain.cancelScheduledValues(0);
      strip.right.gain.cancelScheduledValues(0);
      strip.left.gain.value = levels[0];
      strip.right.gain.value = levels[1];
    }
  },

  startVoices(offset) {
    if (this.key !== sourceKey()) return false;
    this.priming = false;
    this.limiter?.port?.postMessage({ type: 'transport', on: true });
    const lanes = this.core?.lanes;
    const reads = [...this.buffers].some(([id, buffer]) => buffer.stream && !lanes?.takes(id));
    let when = this.ctx.currentTime + (reads ? STREAM_LEAD_S : lanes?.working ? LANE_LEAD_S : 0.06);
    this.bounds = loopBounds();
    const rate = this.ctx.sampleRate;
    if (this.core) when = wholeFrame(Math.ceil((when * rate) / 128) * 128, rate, 128) / rate;
    // Joining something that is already sounding: the place it will have reached at 'when'.
    if (typeof offset === 'function') {
      offset = offset(when);
      const b = this.bounds;
      if (b && b.end > b.start && offset >= b.end) offset = b.start + ((offset - b.start) % (b.end - b.start));
    }
    if (this.core) {
      offset = wholeFrame(Math.round(offset * rate), rate, 1) / rate;
      this.startCore(when, offset);
    }
    // The ceiling in the output stage takes the mix from where the core puts its first sample out.
    const from = Math.round(offset * this.ctx.sampleRate);
    const at = Math.round(when * this.ctx.sampleRate) + (this.core?.layout?.stem_latency ?? 0);
    this.ceilingPad = ceilingPad(at, from);
    this.monitor?.port?.postMessage({ type: 'transport', on: true, at, offset: from });
    notePreview.reconcile();
    const previewed = new Set(notePreview.tracks());
    // Said first, so that tracks keyed from a previewed one get real voices too.
    for (const id of previewed) this.core?.lanes?.release(id, 'preview', true, when - this.ctx.currentTime);
    for (const [id, buffer] of this.buffers) {
      if (!previewed.has(id) && (this.core || !isReturn(id))) this.startBuffer(id, buffer, when, offset, Boolean(this.core));
    }
    for (const id of previewed) this.startPreview(id, when, offset);
    this.startedAt = when;
    this.offset = offset;
    this.running = true;
    this.rack.start(when, offset);
    this.apply();
    startAutomationTimer();
    if (!this.watch) this.watchTime();
    return true;
  },

  // While the transport runs, a track can switch between its render and its live notes (an edit, a
  // history change, a reload). The voices the switch needs are prepared first; the handover is then
  // timed on the audio clock, so an edit that arrives shortly before a note still hands over on it: a
  // frame PREVIEW_LEAD_S ahead is chosen, the incoming voices are built muted before any source is
  // connected, and if less than PREVIEW_GUARD_S of that lead is left once they exist they are dropped
  // and the frame is chosen again. The incoming voices ramp in and the outgoing voice fades out on the
  // committed frame; the outgoing voice is never ended on a frame that is not committed, so when every
  // try misses it keeps playing and the handover is tried again shortly.
  refreshPreview() {
    if (!this.running || !this.ctx || this.key !== sourceKey()) return;
    const ctx = this.ctx;
    const previewed = new Set(notePreview.tracks());
    const entering = [...previewed].filter((id) => !this.voices.some((voice) => voice.preview && !voice.ending && voice.id === id));
    // Preparation: synthesize the voices the edit needs. No frame is chosen yet.
    for (const id of entering) notePreview.ready(ctx, id, this.timeAt(ctx.currentTime));
    const rate = ctx.sampleRate;
    const frame = (t) => Math.ceil(t * rate) / rate;
    const started = [];
    const drop = () => {
      for (const item of started) {
        const index = this.voices.indexOf(item.voice);
        if (index >= 0) this.voices.splice(index, 1);
        try { item.voice.input.gain.cancelScheduledValues(0); item.voice.input.gain.value = 0; } catch (error) { /* gone with the context */ }
        try { item.voice.source.stop(); } catch (error) { if (error.name !== 'InvalidStateError') throw error; }
        try { item.voice.input.disconnect(); } catch (error) { /* already disconnected */ }
      }
      started.length = 0;
    };
    for (let attempt = 0; attempt < PREVIEW_TRIES; attempt += 1) {
      const now = ctx.currentTime;
      const at = Math.max(this.startedAt, frame(now + PREVIEW_LEAD_S));
      // A track whose voice an earlier switch scheduled and that does not sound yet switches where that
      // voice would have started, so the voice that never sounds takes no room and leaves no gap;
      // everything else hands over at `at`.
      const when = new Map();
      for (const voice of [...this.voices]) {
        if (voice.ending || Boolean(voice.preview) === previewed.has(voice.id)) continue;
        if (voice.at > now) when.set(voice.id, voice.at);
      }
      const start = (id, play) => {
        const t = when.get(id) ?? at;
        const voice = play(t, this.timeAt(t));
        voice.input.gain.setValueAtTime(0, t);
        started.push({ voice, t });
      };
      // Tracks going back to their render: their render voice starts now, the preview voice is ended on
      // the committed frame below.
      const leaving = [...new Set(this.voices.filter((voice) => voice.preview && !previewed.has(voice.id)).map((voice) => voice.id))]
        .filter((id) => !this.voices.some((voice) => voice.id === id && !voice.preview && !voice.ending));
      for (const id of leaving) {
        const buffer = this.buffers.get(id);
        if (buffer) start(id, (t, from) => this.startBuffer(id, buffer, t, from, false, true));
      }
      for (const id of entering) start(id, (t, from) => this.startPreview(id, t, from, true));
      const now1 = ctx.currentTime;
      // A frame chosen now must still have PREVIEW_GUARD_S of lead left once the voices exist; a frame
      // inherited from a voice that does not sound yet is valid while it is still ahead. A try that
      // misses drops only its own new voices (muted, never sounding); the next try picks the frames again.
      if (started.some((item) => (when.has(item.voice.id) ? item.t <= now1 : item.t - now1 < PREVIEW_GUARD_S))) {
        drop();
        continue;
      }
      // Commit: the incoming voices fade in and the outgoing voices fade out on the same frame.
      for (const item of started) item.voice.input.gain.linearRampToValueAtTime(1, item.t + SWAP_FADE_S);
      for (const voice of [...this.voices]) {
        if (started.some((item) => item.voice === voice)) continue;
        if (voice.ending || Boolean(voice.preview) === previewed.has(voice.id)) continue;
        if (when.has(voice.id)) {
          const t = when.get(voice.id);
          this.endVoice(voice, t);
          voice.input.gain.cancelScheduledValues(0);
          voice.input.gain.value = 0;
          if (!voice.preview) voice.source.stop(t);
        } else {
          this.endVoice(voice, at);
        }
      }
      return;
    }
    // Every try missed the guard: the outgoing voices were never touched; try again shortly.
    if (!this.deferTimer) {
      this.deferTimer = setTimeout(() => {
        this.deferTimer = null;
        if (this.running && this.key === sourceKey()) this.refreshPreview();
      }, PREVIEW_DEFER_MS);
    }
  },

  // A new render landed while the transport runs. Tracks whose audio is
  // unchanged keep their voices; changed ones cross over on one sample frame
  // ahead of the clock, at the position the old voice plays there, so nothing
  // drops, repeats or doubles. current() answers false once Pause, Stop or a
  // newer start followed.
  async refresh(current) {
    const ok = await this.load();
    if (!ok || (current && !current()) || !this.running) return ok;
    if (this.streams()) {
      await this.prime(this.time(), false);
      if ((current && !current()) || !this.running) return ok;
    }
    this.swap();
    return true;
  },

  // Tracks coming back from the workers get voices that sound before they are taken from them.
  // Resolves when those are heard; null when no voice has to be made.
  restore(ids) {
    if (!this.running || !this.voices.some((voice) => voice.stub && !voice.ending && ids.includes(voice.id))) return null;
    const turn = this.turn;
    const ready = this.streams() ? this.prime(this.time(), false) : Promise.resolve();
    return ready.then(() => {
      if (turn !== this.turn || !this.running) return undefined;
      this.swap();
      return new Promise((resolve) => setTimeout(resolve, (SWAP_LEAD_S + SWAP_FADE_S) * 1000));
    });
  },

  // An older effect run by the page stays until its print has taken its place and no voice plays through it.
  sweep() {
    for (const insert of this.released) {
      if (this.buffers.get(insert.id) === insert.buffer || this.voices.some((voice) => voice.insert === insert)) continue;
      this.released.delete(insert);
      if (this.inserts.get(insert.id) === insert) this.inserts.delete(insert.id);
      insert.node.port.postMessage({ type: 'end' });
      insert.node.disconnect();
    }
  },

  swap() {
    const ctx = this.ctx;
    const rate = ctx.sampleRate;
    const at = Math.max(this.startedAt, Math.ceil((ctx.currentTime + SWAP_LEAD_S) * rate) / rate);
    const from = this.timeAt(at);
    notePreview.reconcile();
    const previewed = new Set(notePreview.tracks());
    const kept = new Set();
    for (const voice of [...this.voices]) {
      if (voice.ending) continue;
      // A voice of another render (a switch to another tag) never stays: the mixer only drives the loaded one.
      // A voice that only keeps a worker's place makes no sound once the worker no longer does.
      const current = voice.key === this.key && !(voice.stub && !this.core?.lanes?.takes(voice.id))
        && (previewed.has(voice.id) ? Boolean(voice.preview) : !voice.preview && voice.source.buffer === this.buffers.get(voice.id));
      if (current) kept.add(voice.id);
      else this.endVoice(voice, at);
    }
    const started = [];
    const looping = Boolean(this.bounds && this.bounds.end > this.bounds.start);
    for (const [id, buffer] of this.buffers) {
      if (kept.has(id) || previewed.has(id) || (!this.core && isReturn(id))) continue;
      // Past the end of a stem without a loop there is nothing left to play; before it, the new voice starts at
      // exactly the frame the old one plays, so the last 10 ms are never pulled back and heard twice.
      if (!looping && from >= buffer.duration) continue;
      started.push(this.startBuffer(id, buffer, at, from, !looping));
    }
    for (const id of previewed) if (!kept.has(id)) started.push(this.startPreview(id, at, from));
    for (const voice of started) {
      if (SWAP_FADE_S > 0) {
        voice.input.gain.value = 0;
        voice.input.gain.setValueAtTime(0, at);
        voice.input.gain.linearRampToValueAtTime(1, at + SWAP_FADE_S);
      }
    }
    this.apply();
  },

  // Ends a voice at context time 'at' over the swap fade; Stop, Pause and seeks still end it at once.
  endVoice(voice, at) {
    voice.ending = true;
    const end = at + SWAP_FADE_S;
    if (SWAP_FADE_S > 0) {
      voice.input.gain.setValueAtTime(1, at);
      voice.input.gain.linearRampToValueAtTime(0, end);
    }
    const drop = () => {
      const index = this.voices.indexOf(voice);
      if (index < 0) return;
      this.voices.splice(index, 1);
      if (voice.preview) voice.source.stop();
      voice.source.disconnect();
      if (!voice.preview) voice.input.disconnect();
      else setTimeout(() => voice.input.disconnect(), 50);
      this.sweep();
    };
    if (voice.preview) {
      setTimeout(drop, Math.max(0, end - this.ctx.currentTime) * 1000 + 50);
      return;
    }
    voice.source.onended = drop;
    try {
      voice.source.stop(end);
    } catch (error) {
      if (error.name !== 'InvalidStateError') throw error;
    }
  },

  // current() answers false once a newer transport command replaced this start.
  async start(offset, current) {
    const ok = await this.load();
    if (!ok || (current && !current())) return false;
    const from = offset === null ? this.time() : offset;
    this.core?.lanes?.decide();
    if (this.streams()) {
      // Workers starting over drop their tracks from what sounds now, so it stops first, as for a jump.
      if (this.running && this.core?.lanes?.working) {
        this.stopVoices();
        this.offset = from;
        this.priming = true;
      }
      await this.prime(from);
      if (current && !current()) return false;
    }
    this.stopVoices();
    return this.startVoices(from);
  },

  // The player's clock moves in steps beside the audio clock's, so it is read many times and a middle reading
  // used. Called each frame while the file plays.
  read(player) {
    const value = fileStart() + player.currentTime - this.ctx.currentTime;
    // A jump or a loop: what was read before says nothing any more.
    if (this.readings.length && Math.abs(value - middle(this.readings)) > READING_JUMP_S) this.readings = [];
    this.readings.push({ value, at: performance.now() });
    if (this.readings.length > READINGS) this.readings.shift();
  },

  // How far the player is ahead of the audio clock: from the readings taken while it played, else read now.
  async ahead(player) {
    const now = fileStart() + player.currentTime - this.ctx.currentTime;
    const last = this.readings.at(-1);
    if (this.readings.length === READINGS && performance.now() - last.at < 500 && Math.abs(now - middle(this.readings)) < READING_JUMP_S) return middle(this.readings);
    const readings = [];
    for (let i = 0; i < 7; i += 1) {
      readings.push({ value: fileStart() + player.currentTime - this.ctx.currentTime });
      await new Promise((resolve) => setTimeout(resolve, 7));
    }
    return middle(readings);
  },

  // What a load is made from. While it is unchanged, what is loaded can start at once.
  loadStamp() {
    return JSON.stringify([sourceKey(), this.revision, state.song?.song]);
  },

  loaded() {
    return this.loadedRaw === state.raw && !this.stale.size && !drafting() && this.loadedAs === this.loadStamp();
  },

  // Starts the loaded mix in step with 'player', which is sounding. Resolves to the context time at which
  // the mix is heard, or null when it could not start.
  async join(player, current) {
    const ok = this.loaded() || await this.load();
    if (!ok || (current && !current())) return null;
    // Workers cannot start at a place already passed: they aim ahead of the player, and the mix
    // joins when it gets there.
    this.core?.lanes?.decide();
    const lanes = this.core?.lanes?.working ? this.core.lanes : null;
    let target = 0;
    // Once more when priming took longer than the workers aimed ahead by.
    for (let again = 0; this.streams() && again < (lanes ? 2 : 1) && fileStart() + player.currentTime + LANE_LEAD_S > target; again += 1) {
      target = fileStart() + player.currentTime + (lanes ? lanes.primeSeconds : 0);
      await this.prime(target);
      if (current && !current()) return null;
    }
    this.stopVoices();
    const ahead = await this.ahead(player);
    if (current && !current()) return null;
    const late = this.lag();
    while (lanes && !player.paused && ahead + this.ctx.currentTime + LANE_LEAD_S + late < target) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (current && !current()) return null;
    }
    this.switchedAt = performance.now();
    const started = this.startVoices((when) => ahead + when + late);
    return started ? this.startedAt + late : null;
  },

  // How far behind its voices the mix is heard: the core, and the output limiter a file does not pass through.
  lag() {
    return this.delay() + this.ceilingDelay() + latencyFrames(this.ctx.sampleRate) / this.ctx.sampleRate;
  },

  stop() {
    this.offset = this.time();
    this.stopVoices();
    this.running = false;
  },

  // The same place again, with new voices.
  restart() {
    if (!this.running) return;
    const at = this.time();
    this.stopVoices();
    if (!this.startVoices(at)) this.running = false;
  },

  seek(seconds) {
    const was = this.running;
    if (was) this.stopVoices();
    this.offset = seconds;
    if (!was) return;
    this.core?.lanes?.decide();
    if (!this.streams()) {
      if (!this.startVoices(seconds)) this.running = false;
      return;
    }
    // Silent until the audio at the new place has arrived; the newest jump wins.
    this.priming = true;
    const turn = this.turn;
    this.prime(seconds).then(
      () => {
        if (turn === this.turn && this.running && !this.startVoices(seconds)) this.running = false;
      },
      (error) => {
        if (turn !== this.turn) return;
        this.priming = false;
        this.running = false;
        this.late(0, error);
      },
    );
  },

  // The song time heard now: what the core plays reaches the ear after the output limiter and the
  // sound device.
  time() {
    if (!this.running || this.priming || !this.ctx) return this.offset;
    const device = Number.isFinite(this.ctx.outputLatency) ? this.ctx.outputLatency : 0;
    const limiter = this.limiter ? latencyFrames(this.ctx.sampleRate) / this.ctx.sampleRate : 0;
    return this.timeAt(this.ctx.currentTime - this.delay() - this.ceilingDelay() - limiter - device);
  },

  // The song time that context time 'at' plays while the transport runs.
  timeAt(at) {
    let pos = this.offset + Math.max(0, at - this.startedAt);
    const b = this.bounds;
    if (b && b.end > b.start && pos >= b.end) pos = b.start + ((pos - b.start) % (b.end - b.start));
    return pos;
  },
};

live.rack = new Returns(live);
notePreview.onChange = () => live.refreshPreview();

function startAutomationTimer() {
  if (automationTimer !== null || !automationSource || !live.running || typeof setInterval !== 'function') return;
  automationTimer = setInterval(() => {
    if (!live.running) {
      stopAutomationTimer();
      return;
    }
    live.apply();
  }, AUTO_APPLY_MS);
  if (automationTimer && typeof automationTimer.unref === 'function') automationTimer.unref();
}

function stopAutomationTimer() {
  if (automationTimer !== null) {
    clearInterval(automationTimer);
    automationTimer = null;
  }
}

// fn(trackId, timeSeconds) -> {gain_db?, pan?} or null.
// While a source is set, live playback applies its values instead of the track's static gain and pan.
// A null result (or no source) keeps the static behaviour.
export function setAutomationSource(fn) {
  automationSource = typeof fn === 'function' ? fn : null;
  if (!automationSource) {
    stopAutomationTimer();
    return;
  }
  if (live.running) {
    live.apply();
    startAutomationTimer();
  }
}

export function amplitudeToDb(value) {
  if (!(value > 0)) return -120;
  return Math.max(-120, 20 * Math.log10(value));
}

export function measureSamples(samples) {
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i];
    const abs = Math.abs(value);
    if (abs > peak) peak = abs;
    sum += value * value;
  }
  const rms = samples.length ? Math.sqrt(sum / samples.length) : 0;
  return { peak, rms, peak_db: amplitudeToDb(peak), rms_db: amplitudeToDb(rms) };
}

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  return Date.now();
}

function advanceMeter(id, sample, now) {
  const prev = meterState.get(id) || { hold_db: -120, hold_at: now, last_at: now, clip: false };
  const dt = Math.max(0, (now - prev.last_at) / 1000);
  let holdDb = prev.hold_db;
  let holdAt = prev.hold_at;
  if (sample.peak_db >= holdDb) {
    holdDb = sample.peak_db;
    holdAt = now;
  } else if (now - holdAt > HOLD_MS) {
    holdDb = Math.max(sample.peak_db, holdDb - HOLD_FALL_DB_PER_SECOND * dt);
    holdAt = now - HOLD_MS;
  }
  const next = {
    peak: sample.peak,
    rms: sample.rms,
    peak_db: sample.peak_db,
    rms_db: sample.rms_db,
    hold_db: holdDb,
    hold_at: holdAt,
    last_at: now,
    clip: Boolean(prev.clip) || sample.peak >= CLIP_THRESHOLD,
  };
  meterState.set(id, next);
  return { peak: next.peak, rms: next.rms, peak_db: next.peak_db, rms_db: next.rms_db, hold_db: next.hold_db, clip: next.clip };
}

function readVoiceMeter(id, now) {
  const voice = live.voices.find((item) => item.id === id);
  const silent = { peak: 0, rms: 0, peak_db: -120, rms_db: -120 };
  if (!voice || !voice.tap || typeof voice.tap.getFloatTimeDomainData !== 'function') return advanceMeter(id, silent, now);
  const size = voice.tap.fftSize || METER_FFT_SIZE;
  if (!voice.samples || voice.samples.length !== size) voice.samples = new Float32Array(size);
  voice.tap.getFloatTimeDomainData(voice.samples);
  return advanceMeter(id, measureSamples(voice.samples), now);
}

// Per-track live meter API. Readings come from each stem before its fader and gains:
// they do not include sends, returns, sidechain or the master chain.
export const trackMeters = {
  reset(id) {
    if (id === undefined || id === null) meterState.clear();
    else meterState.delete(id);
  },
  resetClip(id) {
    if (id === undefined || id === null) {
      for (const entry of meterState.values()) entry.clip = false;
      return;
    }
    const entry = meterState.get(id);
    if (entry) entry.clip = false;
  },
  get(id, now) {
    return readVoiceMeter(id, Number.isFinite(now) ? now : nowMs());
  },
  all(now) {
    const at = Number.isFinite(now) ? now : nowMs();
    const ids = new Set([...state.mix.keys(), ...live.voices.map((voice) => voice.id).filter((id) => !isReturn(id))]);
    const out = {};
    for (const id of ids) out[id] = readVoiceMeter(id, at);
    return out;
  },
};
