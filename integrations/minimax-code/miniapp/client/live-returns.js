// A song's sends and returns in Live, for a mix that does not run in the sound core. What the tracks send,
// after their faders, goes through each return's measured response, so a change is heard at once. A return
// that has no response (compression, drive, moving effects) plays the export's print of the song as saved.
import { state, enc, timing } from '/state.js';
import { getJson } from '/api.js';

const SMOOTH_S = 0.015;
const FADE_S = 0.01;
const LEAD_S = 0.1;
// How long a Play waits for a return that is not ready yet before it starts and lets it join.
const WAIT_MS = 300;
// A print is asked for again this long after a change, and not more often.
const PRINT_WAIT_MS = 300;
const PRINT_EVERY_MS = 1000;
const PRINT_TRIES = 5;
// The next response is made this long after one is taken into use, when the transport has started.
const SPARE_MS = 500;

const linear = (db) => Math.pow(10, db / 20);

// Text that is equal for equal values, whatever order their keys are in.
const canon = (value) => {
  if (Array.isArray(value)) return '[' + value.map(canon).join() + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canon(value[key])).join() + '}';
  return JSON.stringify(value);
};

// The same value the export's curve has: straight between points, held before the first and after the last.
function onLine(points, bar) {
  const sorted = [...points].sort((a, b) => a[0] - b[0]);
  if (bar <= sorted[0][0]) return sorted[0][1];
  for (let i = 1; i < sorted.length; i += 1) {
    const [at, value] = sorted[i];
    const [from, start] = sorted[i - 1];
    if (bar <= at) return at > from ? start + ((value - start) * (bar - from)) / (at - from) : value;
  }
  return sorted.at(-1)[1];
}

export class Returns {
  constructor(live) {
    this.live = live;
    // Name to the return as it plays: the response behind a send, or the print.
    this.buses = new Map();
    this.task = Promise.resolve();
    this.key = '';
    // What the loaded answer was asked for.
    this.signature = '';
    // Values being dragged, heard before they are saved.
    this.drafts = new Map();
    this.printed = '';
    // Where the journal stood when the loaded answer was asked for.
    this.saved = 0;
    // A return left out because nothing fed its print.
    this.silent = false;
    this.asked = { mix: '', tries: 0, at: 0 };
    this.timer = null;
    // Asked for when a render was shown, for the first load that wants the same.
    this.early = null;
    // The request a Play has already waited for.
    this.late = null;
  }

  // Returns that are only brought up to date once a change is saved.
  get prints() {
    return this.silent || [...this.buses.values()].some((bus) => !bus.response);
  }

  wanted() {
    const song = state.song && state.song.song;
    return Boolean(song && Object.keys(song.returns || {}).length && !(this.live.core && this.live.core.whole));
  }

  signatureFor(key) {
    const { returns, bpm, time_signature: meter, loop, sound } = state.song.song;
    // Everything of a return but its level, which is applied live, and the song's time, which its tools are told.
    const made = Object.entries(returns).map(([name, { gain_db: gain, ...spec }]) => [name, spec]);
    return key + '\n' + this.live.revision + '\n' + canon([Object.fromEntries(made), [bpm, meter || [4, 4], loop || null, sound || 1]]);
  }

  // Asked for as soon as a render is shown, so that the first Play does not wait for the server.
  warm(key) {
    const song = state.song && state.song.song;
    if (!song || !Object.keys(song.returns || {}).length) return;
    const signature = this.signatureFor(key);
    if (signature === this.signature || signature === this.early?.signature) return;
    const data = this.fetchData();
    data.catch(() => {});
    this.early = { signature, data, saved: state.journalSeq };
  }

  fetchData() {
    return getJson('/api/live/returns?id=' + enc(state.songId) + '&tag=' + enc(state.tag || 'studio'));
  }

  // Asked for beside the stems, which take far longer. Null when nothing changed since the last answer.
  ask(key) {
    const song = state.song && state.song.song;
    if (!song || !Object.keys(song.returns || {}).length || !this.live.ctx) return null;
    const signature = this.signatureFor(key);
    if (signature === this.signature && key === this.key) return null;
    const early = this.early?.signature === signature ? this.early : null;
    this.early = null;
    const saved = early ? early.saved : state.journalSeq;
    const answer = this.request(key, early?.data);
    answer.catch(() => {});
    return { key, signature, answer, saved };
  }

  async request(key, early) {
    const songId = state.songId;
    const tag = state.tag || 'studio';
    const data = await (early || this.fetchData());
    const loaded = await Promise.all(Object.entries(data.buses || {}).map(async ([name, info]) => {
      const found = info.file ? info : info.printed;
      if (!found) return [name, null];
      const held = this.buses.get(name);
      let buffer = held && held.file === found.file ? held.buffer : null;
      if (!buffer) {
        const url = '/api/audio?id=' + enc(songId) + '&tag=' + enc(tag) + '&kind=raw_return&name=' + enc(name) + '&file=' + enc(found.file);
        const response = await fetch(url);
        if (!response.ok) throw new Error('The return ' + name + ' could not be loaded.');
        buffer = await this.live.ctx.decodeAudioData(await response.arrayBuffer());
      }
      return [name, { response: Boolean(info.file), file: found.file, mono: Boolean(info.mono), gain: found.gain_db || 0, buffer }];
    }));
    return { key, loaded, mix: data.mix, errors: data.errors || {} };
  }

  // Brings the returns in step with the song: one at a time, waiting only so long.
  sync(key, asked = this.ask(key)) {
    if (!this.wanted()) {
      this.clear();
      return Promise.resolve();
    }
    if (!asked) return this.settle(this.task);
    this.signature = asked.signature;
    this.key = asked.key;
    this.saved = asked.saved;
    const task = this.task.then(async () => {
      try {
        const answer = await asked.answer;
        if (answer.key !== this.key || !this.wanted()) return;
        this.take(answer);
      } catch (error) {
        if (asked.key !== this.key) return;
        this.signature = '';
        this.live.problem('Live could not play the returns: ' + error.message);
      }
    });
    this.task = task;
    return this.settle(task);
  }

  // One Play waits for an answer; the ones after it start at once while it is still on its way.
  settle(task) {
    if (this.late === task) return Promise.resolve();
    const late = new Promise((resolve) => {
      setTimeout(() => {
        this.late = task;
        resolve();
      }, WAIT_MS).unref?.();
    });
    return Promise.race([task, late]);
  }

  take({ loaded, mix, errors }) {
    const playing = this.live.running && !this.live.priming;
    // Old and new prints cross over on the same frame.
    const at = playing ? Math.max(this.live.startedAt, this.live.ctx.currentTime + LEAD_S) : undefined;
    const names = new Set(loaded.filter(([, found]) => found).map(([name]) => name));
    for (const name of [...this.buses.keys()]) if (!names.has(name)) this.remove(name, at);
    let fresh = false;
    for (const [name, found] of loaded) {
      if (!found) continue;
      const held = this.buses.get(name);
      if (held && held.file === found.file && held.response === found.response) {
        held.gain = found.gain;
        continue;
      }
      if (held) this.remove(name, at);
      this.add(name, found);
      fresh = true;
    }
    this.printed = canon(mix);
    this.silent = loaded.some(([, found]) => !found);
    const failed = Object.keys(errors);
    if (failed.length) this.live.problem('Live leaves out the return ' + failed.join(', ') + ': ' + errors[failed[0]]);
    if (playing && fresh) this.join(at);
    this.live.apply();
  }

  add(name, found) {
    const ctx = this.live.ctx;
    const bus = { ...found, name, level: ctx.createGain(), convolver: null, spare: null, fed: false, input: null, source: null, fade: null };
    if (bus.response) {
      bus.input = ctx.createGain();
      if (bus.mono) {
        bus.input.channelCount = 1;
        bus.input.channelCountMode = 'explicit';
      }
    }
    this.buses.set(name, bus);
    bus.level.gain.value = this.level(name, bus);
    // Made here so that the first Play does not wait for it.
    if (bus.response && Object.keys(state.song?.song?.tracks || {}).some((id) => this.feeds(id, name))) this.renew(bus);
  }

  // Drops a return; a print that is sounding fades out at context time 'at'.
  remove(name, at) {
    const bus = this.buses.get(name);
    this.buses.delete(name);
    const drop = () => {
      this.silence(bus);
      bus.convolver?.disconnect();
      bus.input?.disconnect();
      bus.level.disconnect();
    };
    if (at === undefined || !bus.source) {
      drop();
      return;
    }
    bus.fade.gain.setValueAtTime(1, at);
    bus.fade.gain.linearRampToValueAtTime(0, at + FADE_S);
    bus.source.onended = drop;
    bus.source.stop(at + FADE_S);
  }

  clear() {
    for (const name of [...this.buses.keys()]) this.remove(name);
    this.signature = '';
    this.printed = '';
    this.silent = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  // The track lanes a send is taken from: behind the core they last, without it every voice has its own.
  lanes() {
    if (this.live.core) return [...this.live.coreStrips];
    return this.live.voices.filter((voice) => voice.merge).map((voice) => [voice.id, voice]);
  }

  // Sends one lane, after its fader, to every return that has a response.
  wire(id, lane, at, now) {
    if (!this.buses.size && !lane.sends) return;
    lane.sends ||= new Map();
    for (const [name, send] of lane.sends) {
      if (this.buses.get(name) === send.bus) continue;
      send.gain.disconnect();
      lane.sends.delete(name);
    }
    for (const [name, bus] of this.buses) {
      if (!bus.response) continue;
      let send = lane.sends.get(name);
      // A response nothing is sent to is not run: it would cost as much as one that is heard.
      if (!this.feeds(id, name) && (now || !send)) {
        send?.gain.disconnect();
        lane.sends.delete(name);
        continue;
      }
      const value = this.send(id, name, at);
      if (!send) {
        if (!bus.convolver) this.renew(bus);
        send = { bus, gain: this.live.ctx.createGain() };
        send.gain.gain.value = value;
        lane.merge.connect(send.gain);
        send.gain.connect(bus.input);
        lane.sends.set(name, send);
      } else if (now) {
        send.gain.gain.cancelScheduledValues(0);
        send.gain.gain.value = value;
      } else {
        send.gain.gain.setTargetAtTime(value, this.live.ctx.currentTime, SMOOTH_S);
      }
    }
  }

  unwire(lane) {
    for (const send of lane.sends?.values() || []) send.gain.disconnect();
    lane.sends?.clear();
  }

  // Whether a track sends anything to a return at any time in the song.
  feeds(id, name) {
    const track = state.song?.song?.tracks?.[id];
    if (!track) return false;
    const draft = this.drafts.get('send\n' + id + '\n' + name);
    if (draft === undefined && track.automation?.sends?.[name]?.length) return true;
    const held = draft ?? track.sends?.[name];
    return held !== undefined && held !== null && held > -60;
  }

  // The gain of a track's send at song time 'at', as the export applies it after the fader.
  send(id, name, at) {
    const track = state.song?.song?.tracks?.[id];
    if (!track) return 0;
    const draft = this.drafts.get('send\n' + id + '\n' + name);
    const points = track.automation?.sends?.[name];
    const held = draft ?? track.sends?.[name];
    if (points?.length && draft === undefined) return linear(onLine(points, at / timing(state.song.song).bar));
    return held === undefined || held === null || held <= -60 ? 0 : linear(Number(held));
  }

  level(name, bus) {
    const spec = state.song?.song?.returns?.[name];
    const db = Number(this.drafts.get('return\n' + name) ?? spec?.gain_db ?? 0);
    // A print already has the gain the song was saved with.
    return linear(db - bus.gain);
  }

  // A value being dragged; with no value, the saved one is heard again.
  preview(kind, value, id, name = id) {
    const key = kind === 'send' ? 'send\n' + id + '\n' + name : 'return\n' + name;
    if (value === undefined) this.drafts.delete(key);
    else this.drafts.set(key, value);
    this.live.apply();
  }

  apply(at) {
    if (this.key !== state.songId + '|' + state.tag || !this.wanted()) return;
    for (const [id, lane] of this.lanes()) this.wire(id, lane, at, false);
    for (const [name, bus] of this.buses) bus.level.gain.setTargetAtTime(this.level(name, bus), this.live.ctx.currentTime, SMOOTH_S);
    this.refresh();
  }

  // The mix as the server describes it, from what the page holds.
  mix() {
    const tracks = {};
    for (const [id, track] of Object.entries(state.song.song.tracks || {})) {
      const held = state.mix.get(id) || {};
      const auto = track.automation || {};
      const lanes = Object.fromEntries(['gain_db', 'pan', 'sends'].filter((key) => auto[key] && Object.keys(auto[key]).length).map((key) => [key, auto[key]]));
      tracks[id] = [Number(held.gain_db) || 0, Number(held.pan) || 0, Boolean(held.mute), Boolean(held.solo), track.sends || {}, lanes];
    }
    const returns = Object.fromEntries(Object.entries(state.song.song.returns || {}).map(([name, spec]) => [name, [spec.chain, Number(spec.gain_db) || 0]]));
    return canon({ tracks, returns });
  }

  // Asks for the prints again when the mix differs from the one they were made of, or something was
  // saved since: a print also holds the notes and tools of the tracks that feed it.
  refresh() {
    if (!this.prints || this.timer !== null || this.key !== state.songId + '|' + state.tag || !this.wanted()) return;
    const mix = this.mix();
    if (mix === this.printed && state.journalSeq === this.saved) return;
    const wanted = mix + state.journalSeq;
    if (wanted !== this.asked.mix) this.asked = { mix: wanted, tries: 0, at: this.asked.at };
    if (this.asked.tries >= PRINT_TRIES) return;
    const wait = Math.max(PRINT_WAIT_MS, this.asked.at + PRINT_EVERY_MS - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.wanted() || !this.prints) return;
      this.asked.tries += 1;
      this.asked.at = Date.now();
      this.signature = '';
      void this.sync(this.key);
    }, wait);
    this.timer.unref?.();
  }

  // Taking a long response into a convolver takes tens of milliseconds.
  make(bus) {
    const convolver = this.live.ctx.createConvolver();
    convolver.normalize = false;
    convolver.buffer = bus.buffer;
    return convolver;
  }

  // A fresh response: nothing it heard before the transport moved is left. The one after it is made
  // a moment later, so that neither a Play nor a jump waits for it.
  renew(bus) {
    const convolver = bus.spare || this.make(bus);
    bus.spare = null;
    bus.fed = false;
    if (bus.convolver) bus.convolver.disconnect();
    bus.input.disconnect();
    bus.input.connect(convolver);
    convolver.connect(bus.level);
    bus.convolver = convolver;
    const spare = setTimeout(() => {
      if (this.buses.get(bus.name) === bus) bus.spare ||= this.make(bus);
    }, SPARE_MS);
    spare.unref?.();
  }

  output() {
    return this.live.core ? this.live.trackBus : this.live.monitor;
  }

  // The transport starts: song time 'offset' at context time 'when'.
  start(when, offset) {
    for (const [id, lane] of this.lanes()) this.wire(id, lane, offset, true);
    for (const [name, bus] of this.buses) {
      bus.level.disconnect();
      bus.level.connect(this.output());
      bus.level.gain.cancelScheduledValues(0);
      bus.level.gain.value = this.level(name, bus);
      bus.fed = true;
      if (!bus.response) this.play(bus, when + this.live.delay(), offset);
    }
  }

  // Returns that arrived while the transport runs join it.
  join(at) {
    for (const bus of this.buses.values()) {
      bus.level.disconnect();
      bus.level.connect(this.output());
      bus.fed = true;
      if (!bus.response && !bus.source) this.play(bus, at, this.live.timeAt(at - this.live.delay()), true);
    }
  }

  // Like a stem, a print that can no longer start on time starts a moment later with the sample due then.
  play(bus, when, offset, fadeIn = false) {
    if (offset >= bus.buffer.duration) return;
    const fade = this.live.ctx.createGain();
    if (fadeIn) {
      fade.gain.value = 0;
      fade.gain.setValueAtTime(0, when);
      fade.gain.linearRampToValueAtTime(1, when + FADE_S);
    }
    fade.connect(bus.level);
    bus.source = this.live.startWhole(bus.buffer, fade, when, offset).source;
    bus.fade = fade;
  }

  silence(bus) {
    if (bus.source) {
      try {
        bus.source.stop();
      } catch (error) {
        if (error.name !== 'InvalidStateError') throw error;
      }
      bus.source.disconnect();
      bus.fade.disconnect();
    }
    bus.source = null;
    bus.fade = null;
  }

  // Stop, Pause and jumps cut the tails, as the sound core does.
  stop() {
    for (const bus of this.buses.values()) {
      this.silence(bus);
      if (bus.convolver && bus.fed) this.renew(bus);
    }
  }
}
