// What a lane worker does: keeps a core per group, renders them in step a little ahead of what is
// heard, and takes changes back to what is about to be heard. No browser API but what is passed
// in, so it runs under Node as well.
import { Group, CHUNK, wrap } from './render.js';
import { Samples, Pieces, Swap, SWAP_FRAMES } from './source.js';
import { BLOCK } from '../core-host.js';

export const RATE = 48000;
// How far ahead of the playhead the groups are rendered. A group being turned stays just ahead of
// it: what is rendered is not rendered again, so a turn is heard this much later.
export const LEAD = RATE;
export const HOT_LEAD = Math.round(0.1 * RATE);
// How long after a turn a group stays just ahead of the playhead.
const HOT_FRAMES = 20 * RATE;
// Groups not being turned that are rendered in one step, so that a turned one never waits long.
const BATCH = 6;
// Silence each new group runs while nothing plays, so that the core's code is compiled for speed
// before the first Play.
const REHEARSAL = RATE / 2;
// Whole blocks of so many seconds: a run up to a start must end on the block the sound starts with.
const blocks = (seconds) => Math.ceil((seconds * RATE) / BLOCK) * BLOCK;
const silence = (name, frame, count, left, right, at) => {
  left.fill(0, at, at + count);
  right.fill(0, at, at + count);
};

export class Lanes {
  // send(message, transfer) reaches the audio thread; tell(message) the page; later(fn) runs fn soon.
  constructor(bytes, { send, tell, later }) {
    this.module = new WebAssembly.Module(bytes);
    this.send = send;
    this.tell = tell;
    this.later = later;
    this.groups = new Map();
    this.sources = new Map();
    this.sounds = new Map();
    // The newest stored values of each tool's lanes, for groups made later.
    this.levels = new Map();
    this.hop = 0;
    this.gen = 0;
    this.loop = null;
    this.played = 0;
    this.from = 0;
    this.running = false;
    this.scheduled = false;
    this.waiting = null;
    // True while the pieces a start plays first are fetched.
    this.fetching = false;
    this.spare = [];
    this.announced = 0;
    this.lastErrors = new Map();
    // Frames before the start that are sent too, for the returns and master.
    this.warm = 0;
  }

  // groups: [{ key, song, members }], replaced groups keep running where their key is the same.
  song(groups, sounds = []) {
    for (const [name, samples] of sounds) this.sounds.set(name, samples);
    const next = new Map();
    for (const { key, song, text, preRoll } of groups) {
      let group = this.groups.get(key);
      // One that has rested takes the next load even unchanged, to drop what the audio thread's drops.
      if (group && group.text === text && (this.running || !group.rested)) {
        group.warmUp = blocks(preRoll);
        next.set(key, group);
        continue;
      }
      const fresh = !group;
      if (fresh) {
        group = new Group(this.module);
        group.head = this.head();
      }
      group.warmUp = blocks(preRoll);
      group.text = text;
      group.pending = song;
      // A group that plays on runs up with the song it had and takes the new one where its sound is
      // replaced, so that the core crosses over as it does on the audio thread.
      if (!fresh && this.running) this.near(group);
      if (!group.preRoll) this.load(group);
      if (fresh && !this.running) group.rehearse = REHEARSAL;
      // Only these tools and keys hear the track's own fader.
      group.hearsFader = /"fx":"paw:room"|"tap":"fader"/.test(text);
      next.set(key, group);
      // Made while playing: it starts from the playhead, after its tools have run a while before.
      if (fresh && this.running) {
        group.head = this.from + Math.floor((this.played - this.from) / CHUNK) * CHUNK;
        this.prepare(group, group.head, group.head);
      }
    }
    this.groups = next;
    this.pump();
  }

  load(group) {
    const song = group.pending;
    group.pending = null;
    group.rested = false;
    const named = new Set(Object.values(song.tracks).flatMap((track) => (track.fx || []).map((stage) => stage && stage.file)));
    group.load(song, [...this.sounds].filter(([name]) => named.has(name)));
    const tracks = group.members.map((name, i) => [name, group.metered[i].map((tool) => [tool.name, tool.meters.length]), group.core.w.paw_tap_delay(i)]);
    this.send({ type: 'meter-names', tracks }, []);
    group.loadLevels({ hop: this.hop, lanes: [...this.levels.values()] });
  }

  // A stem of a track, as { samples: [left, right] } or { pieces }. A new one while playing is heard
  // soon, faded over from the old one.
  stem(name, source) {
    const made = source.pieces ? new Pieces(source.pieces) : new Samples(source.samples[0], source.samples[1]);
    const old = this.sources.get(name);
    const group = old && this.running && [...this.groups.values()].find((item) => item.members.includes(name));
    if (group) this.near(group);
    this.sources.set(name, group ? new Swap(old, made, group.head) : made);
    this.pump();
  }

  lanes(values) {
    this.hop = values.hop;
    for (const lane of values.lanes) this.levels.set(lane.name + '#' + lane.lane, lane);
    const tools = new Set(values.lanes.map((lane) => lane.name));
    for (const group of this.groups.values()) {
      if (group.layout?.tools.some((tool) => tools.has(tool.name))) group.loadLevels(values);
    }
  }

  // Turns wait here until the next step, so that a burst of them renders again only once.
  set(track, tool, control, value) {
    for (const group of this.groups.values()) {
      if (!group.members.includes(track)) continue;
      group.hot = this.played + HOT_FRAMES;
      group.turns = group.turns || new Map();
      group.turns.set(track + '/' + tool + '/' + control, [track, tool, control, value]);
    }
    this.pump();
  }

  turn() {
    for (const group of this.groups.values()) {
      if (group.pending && !group.preRoll) this.load(group);
      if (!group.turns?.size) continue;
      this.near(group);
      // Applied once the group has run up again, so that the control glides as on the audio thread.
      if (group.preRoll) continue;
      const turns = [...group.turns.values()];
      group.turns.clear();
      for (const turn of turns) group.set(...turn);
    }
  }

  fader(track, gain_db, pan, on, read) {
    for (const group of this.groups.values()) {
      if (group.members.includes(track) && group.hearsFader) group.fader(track, gain_db, pan, on, read);
    }
  }

  // Starts rendering the song from the unwrapped frame 'from' on. 'warm' frames before it are sent
  // as well, for the audio thread to run its returns and master on.
  start(gen, from, loop, warm = 0) {
    this.gen = gen;
    this.loop = loop;
    this.from = from;
    this.warm = Math.min(warm, from);
    this.played = from;
    this.running = true;
    this.waiting = null;
    this.announced = 0;
    for (const [name, source] of this.sources) if (source.next) this.sources.set(name, this.newest(source));
    for (const group of this.groups.values()) {
      group.head = from - this.warm;
      this.prepare(group, group.head);
      this.ready(group, group.preRoll ? group.preRoll.at : group.head, BLOCK);
    }
    // A start waits for its first pieces and the ones after them, so that none are fetched while
    // the first stretch is rendered.
    const frames = [wrap(from - this.warm, loop), wrap(from, loop)];
    if (loop) frames.push(loop[0]);
    this.fetching = true;
    Promise.all([...this.sources.values()].map((source) => source.keep(frames))).then(() => {
      if (gen !== this.gen) return;
      this.fetching = false;
      this.pump();
    });
    this.pump();
  }

  // The audio thread's core rests once stopped, and its next load drops what it kept for the sake
  // of the sound. The workers' cores do the same, so that their tracks keep the same delay.
  stop() {
    this.running = false;
    for (const group of this.groups.values()) {
      if (!group.layout) continue;
      if (group.pending) this.load(group);
      group.core.w.paw_rest();
      group.rested = true;
    }
  }

  at(gen, u, returned) {
    if (gen !== this.gen) return;
    this.played = u;
    if (returned) this.spare.push(...returned);
    this.pump();
  }

  // Runs a group silently up to frame 'to' from as far before the start 'from' as its tools need.
  prepare(group, to, from = this.from) {
    group.restart();
    const at = Math.max(0, Math.min(to, from - (group.warmUp || 0)));
    group.preRoll = at < to ? { at, to } : null;
  }

  newest(source) {
    return source.next ? this.newest(source.next) : source;
  }

  read(name, frame, count, left, right, at, u) {
    const source = this.sources.get(name);
    if (source) source.copy(frame, count, left, right, at, u);
    else {
      left.fill(0, at, at + count);
      right.fill(0, at, at + count);
    }
  }

  // Waits for the pieces of the members' stems over [u, u + frames). True when they are all here.
  // Every missing piece is asked for at once.
  ready(group, u, frames) {
    let here = true;
    for (const name of group.members) {
      const source = this.sources.get(name);
      if (!source) continue;
      for (let done = 0; done < frames; done += BLOCK) {
        const missing = source.missing(wrap(u + done, this.loop)) || source.missing(wrap(u + done + BLOCK - 1, this.loop));
        if (missing) {
          here = false;
          if (this.waiting) missing.catch(() => {});
          else {
            this.waiting = missing.then(
              () => {
                this.waiting = null;
                this.pump();
              },
              (error) => {
                this.waiting = null;
                this.tell({ type: 'failed', reason: error.message });
              },
            );
          }
          break;
        }
      }
    }
    return here;
  }

  // The least far any group is rendered.
  head() {
    let head = Infinity;
    for (const group of this.groups.values()) head = Math.min(head, group.head);
    return head === Infinity ? this.from - this.warm : head;
  }

  // Brings a group that is rendered far ahead back to just ahead of the playhead, so that a change
  // to it is heard soon: its tools run up to there again from a while before. The audio thread keeps
  // what it has until the new sound overwrites it.
  near(group) {
    if (!this.running || !group.layout || group.preRoll) return;
    const back = Math.floor((group.head - this.played - HOT_LEAD) / CHUNK);
    if (back <= 1) return;
    const to = group.head - back * CHUNK;
    group.restart();
    const at = Math.max(0, to - (group.warmUp || 0));
    group.preRoll = at < to ? { at, to } : null;
    group.head = to;
    this.pump();
  }

  // Renders 'frames' frames from u on for the groups and sends them to the audio thread.
  render(groups, u, frames) {
    const names = groups.flatMap((group) => group.members);
    if (!names.length) return;
    const size = names.length * 2 * frames;
    const fit = this.spare.findIndex((buffer) => buffer.byteLength >= size * 4);
    const data = fit < 0 ? new Float32Array(size) : new Float32Array(this.spare.splice(fit, 1)[0], 0, size);
    const total = groups.reduce((sum, group) => sum + group.meterCount, 0);
    const meters = total ? new Float32Array(total) : null;
    let row = 0;
    let at = 0;
    for (const group of groups) {
      const out = group.members.map(() => {
        const pair = [data.subarray(row * frames, (row + 1) * frames), data.subarray((row + 1) * frames, (row + 2) * frames)];
        row += 2;
        return pair;
      });
      for (let done = 0; done < frames; done += BLOCK) group.block(u + done, this.loop, this.reader, out, done);
      group.head = u + frames;
      if (meters) for (let i = 0; i < group.members.length; i += 1) at = group.meters(i, meters, at);
      this.report(group);
    }
    this.send({ type: 'chunk', gen: this.gen, u, frames, names, data, meters }, meters ? [data.buffer, meters.buffer] : [data.buffer]);
  }

  report(group) {
    const count = group.core.w.paw_error_count();
    if (count === (this.lastErrors.get(group) || 0)) return;
    this.lastErrors.set(group, count);
    if (count) this.tell({ type: 'errors', errors: group.core.errors() });
  }

  get reader() {
    this.readFn = this.readFn || ((name, frame, count, left, right, at, u) => this.read(name, frame, count, left, right, at, u));
    return this.readFn;
  }

  // While nothing plays: a chunk of silence through a group that has run none yet. A start seeks,
  // which forgets it.
  rehearse() {
    for (const group of this.groups.values()) {
      if (!(group.rehearse > 0) || !group.layout) continue;
      for (let done = 0; done < CHUNK; done += BLOCK) group.block(done, null, silence, null, 0);
      group.rehearse -= CHUNK;
      return true;
    }
    return false;
  }

  // One step: a chunk for each group being turned, then either a stretch of a group still running up
  // to its start or a chunk for a few of the others furthest behind.
  step() {
    this.turn();
    // A group is not rendered before the stems of its tracks are here.
    const groups = [...this.groups.values()].filter((group) => group.layout && group.members.every((name) => this.sources.has(name)));
    if (!groups.length) return false;
    let rendered = false;
    for (const group of groups) {
      if (group.preRoll || !(group.hot > this.played) || group.head >= this.played + HOT_LEAD) continue;
      if (this.ready(group, group.head, CHUNK)) rendered = this.advance([group], group.head);
    }
    for (const group of groups) {
      const pre = group.preRoll;
      if (!pre) continue;
      const count = Math.min(CHUNK * 4, pre.to - pre.at);
      if (count > 0) {
        if (!this.ready(group, pre.at, count)) continue;
        for (let done = 0; done < count; done += BLOCK) group.block(pre.at + done, this.loop, this.reader, null, 0);
        pre.at += count;
      }
      if (pre.at >= pre.to) group.preRoll = null;
      return true;
    }
    const cold = groups.filter((group) => !group.preRoll && !(group.hot > this.played));
    let head = Infinity;
    for (const group of cold) if (group.head < this.played + LEAD) head = Math.min(head, group.head);
    if (head !== Infinity) {
      const due = cold.filter((group) => group.head === head).slice(0, BATCH);
      if (due.map((group) => this.ready(group, head, CHUNK)).every(Boolean)) rendered = this.advance(due, head);
    }
    // Heard at once from a first short stretch.
    if (!this.announced && !this.fetching && this.head() >= this.from + CHUNK * 2) {
      this.announced = this.gen;
      this.tell({ type: 'primed', gen: this.gen });
    }
    return rendered;
  }

  advance(groups, head) {
    this.render(groups, head, CHUNK);
    this.letGo(groups.filter((group) => (group.chunks = (group.chunks || 0) + 1) % 16 === 0), head + CHUNK);
    return true;
  }

  letGo(groups, head) {
    const frames = [wrap(this.played, this.loop), wrap(head, this.loop)];
    if (this.loop) frames.push(this.loop[0]);
    for (const group of groups) {
      for (const name of group.members) {
        const source = this.sources.get(name);
        // Nothing renders that far back any more: the old stem is let go.
        if (source?.next && this.played > source.at + SWAP_FRAMES + 2 * RATE) this.sources.set(name, source.next);
        this.sources.get(name)?.keep(frames);
      }
    }
  }

  pump() {
    if (this.scheduled) return;
    this.scheduled = true;
    this.later(() => {
      this.scheduled = false;
      try {
        if (!this.running) {
          this.turn();
          if (this.rehearse()) this.pump();
        } else if (this.step()) this.pump();
      } catch (error) {
        this.tell({ type: 'failed', reason: error.message });
      }
    });
  }
}
