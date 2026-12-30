// One shared transport over up to three prepared mixes. By default exactly one
// voice is audible in its original stereo; a switch is scheduled on the audio
// clock, so the new version starts at the same musical position the old one reaches.
// "Together" plays every column at once on the same clock: each is folded to mono
// and A goes to the left ear, B to both ears and C to the right ear.
// "Replay" plays one selected passage in A, then B, then C, one version at a time,
// each pass on whole samples right after the previous one, over and over until paused.
import { alignedTime, matchGain, musicalTime } from './version-time.js';

export const SLOTS = ['A', 'B', 'C'];
export const LISTEN = ['switch', 'together'];
// Output channels (0 left, 1 right) each column reaches when heard together.
export const ROUTES = { A: [0], B: [0, 1], C: [1] };
// B is in both ears, so it is 3 dB lower per ear (equal power to a one-ear column).
export const SPREAD = { A: 1, B: Math.SQRT1_2, C: 1 };
// Each ear sums at most two columns, one at full spread and B at SPREAD.B, and every
// mono fold peaks no higher than its source. This trim keeps the sum at or below the
// loudest source even when the versions are identical (fully correlated).
export const HEADROOM = 1 / (1 + Math.SQRT1_2);
const LEAD = 0.025;
// From silence the audio thread can already be about 50 ms past the clock the page reads, so the
// first replay pass is placed further ahead; otherwise it starts late and without its fade-in.
const START = 0.1;
const FADE_IN = 0.012;
const FADE_OUT = 0.003;
const RELEASE = 0.03;
// Every replay pass fades in and out over 3 ms, so a pass never starts or stops on a click.
const EDGE = 0.003;

export function secondsAtBar(bar, entry) {
  const [count, unit] = entry.meter;
  return Math.max(0, (bar - (entry.startBar || 0)) * count * 60 / entry.bpm * 4 / unit);
}

// One musical origin for every column: waveforms, rulers, playheads and clicks all use song bars,
// so loop excerpts that start at different bars still line up.
export function sharedTimeline(entries) {
  if (!entries.length) return { origin: 0, bars: 1 };
  const origin = Math.min(...entries.map((item) => item.startBar || 0));
  const end = Math.max(...entries.map((item) => barAt(item.buffer.duration, item)));
  return { origin, bars: Math.max(1, Math.ceil(end - origin)) };
}

export function barAt(seconds, entry) {
  const { bar, beat } = musicalTime(seconds, entry);
  return bar + beat / entry.meter[0];
}

export function createCompareEngine(io) {
  const { onChange = () => {} } = io;
  const slots = new Map();
  const locked = new Map();
  const muted = new Set();
  let active = null;
  let voice = null;
  let group = null;
  let bus = null;
  let offset = 0;
  let mode = 'beats';
  let matched = true;
  let listen = 'switch';
  let replay = { on: false, from: 0, to: 1 };
  let cycle = null;

  const entry = () => (active ? slots.get(active) : null);
  const level = (item) => (matched ? matchGain(item, [...slots.values()]) : 1);
  const spread = (slot) => (muted.has(slot) ? 0 : level(slots.get(slot)) * HEADROOM * SPREAD[slot]);
  // A start time or offset between samples makes the browser interpolate the buffer, which dulls the top octave.
  const onGrid = (t) => (io.context?.sampleRate ? Math.round(t * io.context.sampleRate) / io.context.sampleRate : t);
  const order = () => SLOTS.filter((slot) => slots.has(slot));
  const perBar = (item) => item.meter[0] * 60 / item.bpm * 4 / item.meter[1];

  // The selected bars in a version's own seconds: at its own tempo in bar-and-beat mode, and
  // in seconds mode the seconds those bars take in the first filled pane. It may reach before
  // the start or past the end of the audio; that part of the pass is a rest.
  function span(item) {
    const ref = mode === 'seconds' ? slots.get(order()[0]) : item;
    const origin = ref.startBar || 0;
    return { from: onGrid((replay.from - origin) * perBar(ref)), to: onGrid((replay.to - origin) * perBar(ref)) };
  }

  const audible = (slot) => {
    const item = slots.get(slot);
    const { from, to } = span(item);
    return Math.min(to, item.buffer.duration) > Math.max(from, 0);
  };

  // The pass playing at `at`; before the first one starts, the first one.
  function current(at) {
    const t = at ?? io.context.currentTime;
    let found = cycle.passes[0];
    for (const pass of cycle.passes) if (pass.at <= t) found = pass;
    return found;
  }

  function sweep() {
    if (cycle) active = current().slot;
  }

  // One pass of a version: the window of the selected bars, starting at `at` from `head`
  // (the window start, or a later point when resuming), audio only where the version has it.
  function pass(mine, slot, at, head) {
    const item = slots.get(slot);
    const { from, to } = span(item);
    const begin = head ?? from;
    const next = { slot, item, at, head: begin, from, to, end: onGrid(at + (to - begin)), source: null, gain: null };
    const audioFrom = Math.max(begin, 0);
    const audioTo = Math.min(to, item.buffer.duration);
    if (onGrid(audioTo - audioFrom) <= 0) return next;
    const starts = onGrid(at + (audioFrom - begin));
    const length = onGrid(audioTo - audioFrom);
    const stops = starts + length;
    const edge = Math.min(EDGE, length / 2);
    const target = level(item);
    const source = io.context.createBufferSource();
    source.buffer = item.buffer;
    const gain = io.context.createGain();
    gain.gain.value = 0;
    source.connect(gain).connect(io.output);
    gain.gain.setValueAtTime(0, starts);
    gain.gain.linearRampToValueAtTime(target, starts + edge);
    gain.gain.setValueAtTime(target, stops - edge);
    gain.gain.linearRampToValueAtTime(0, stops);
    source.start(starts, onGrid(audioFrom), length);
    Object.assign(next, { source, gain });
    source.onended = () => {
      source.disconnect();
      gain.disconnect();
      if (cycle !== mine) return;
      topUp();
      onChange('pass');
    };
    return next;
  }

  // Keep two whole cycles scheduled ahead of the clock; each pass that ends adds the next ones.
  function topUp() {
    const mine = cycle;
    const now = io.context.currentTime;
    mine.passes = mine.passes.filter((old, index) => old.end > now - 1 || index === mine.passes.length - 1);
    while (mine.passes.at(-1).end < now + 2 * mine.length) {
      const last = mine.passes.at(-1);
      const list = order();
      mine.passes.push(pass(mine, list[(list.indexOf(last.slot) + 1) % list.length], last.end));
    }
  }

  // Start the cycle with `slot`, from `seconds` when that is inside its window, else from the window start.
  function cycleFrom(at, slot, seconds) {
    const list = order();
    if (!list.some(audible)) return false;
    const { from, to } = span(slots.get(slot));
    const head = Number.isFinite(seconds) && seconds >= from && onGrid(seconds) < to ? onGrid(seconds) : undefined;
    cycle = { passes: [], length: list.reduce((total, other) => { const { from: a, to: b } = span(slots.get(other)); return total + b - a; }, 0) };
    cycle.passes.push(pass(cycle, slot, onGrid(at), head));
    active = slot;
    topUp();
    return true;
  }

  // Restart the cycle just ahead of the clock with `slot`, at the musical position reached there.
  function recycle(slot = active) {
    const at = io.context.currentTime + LEAD;
    const was = current(at).item;
    const here = position(at);
    halt(at);
    const next = slots.get(slot);
    if (!cycleFrom(at, slot, was === next ? here : alignedTime(here, was, next, mode))) { active = slot; offset = 0; }
  }

  function position(at) {
    if (cycle) {
      const now = current(at);
      return Math.max(0, Math.min(now.to, now.head + Math.max(0, (at ?? io.context.currentTime) - now.at)));
    }
    if (group) return Math.min(group.end, group.offset + Math.max(0, (at ?? io.context.currentTime) - group.startAt));
    if (!voice) return offset;
    return Math.min(voice.item.buffer.duration, voice.offset + Math.max(0, (at ?? io.context.currentTime) - voice.startAt));
  }

  function release(old, at) {
    old.gain.gain.cancelScheduledValues(at);
    old.gain.gain.setTargetAtTime(0, at, FADE_OUT);
    old.source.stop(at + RELEASE);
  }

  function start(item, when, from) {
    const at = onGrid(when);
    const source = io.context.createBufferSource();
    source.buffer = item.buffer;
    const gain = io.context.createGain();
    gain.gain.value = 0;
    source.connect(gain).connect(io.output);
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(level(item), at + FADE_IN);
    source.start(at, onGrid(from));
    const next = { source, gain, item, startAt: at, offset: from };
    source.onended = () => {
      source.disconnect();
      gain.disconnect();
      if (voice !== next) return;
      voice = null;
      offset = 0;
      onChange('ended');
    };
    return next;
  }

  // The mix a column plays together with the reference: in bar-and-beat mode a column
  // at another tempo uses its pitch-kept copy at the reference tempo, when one is loaded.
  function playable(slot) {
    const item = slots.get(slot);
    const ref = entry();
    if (mode !== 'beats' || slot === active || !ref || item.bpm === ref.bpm) return item;
    const copy = locked.get(slot);
    return copy && copy.of === item && copy.bpm === ref.bpm ? copy : item;
  }

  function merger() {
    if (!bus || bus.context !== io.context) {
      const node = io.context.createChannelMerger(2);
      node.connect(io.output);
      bus = { context: io.context, node };
    }
    return bus.node;
  }

  function route(slot, at, refAt) {
    const ref = entry();
    const item = playable(slot);
    // A column whose excerpt starts at a later bar waits for the reference to reach it.
    const wait = slot === active || mode !== 'beats' ? 0 : Math.max(0, alignedTime(0, item, ref, mode) - refAt);
    const from = wait ? 0 : slot === active ? refAt : alignedTime(refAt, ref, item, mode);
    if (from >= item.buffer.duration) return;
    const source = io.context.createBufferSource();
    source.buffer = item.buffer;
    const gain = io.context.createGain();
    gain.gain.value = 0;
    const fold = io.context.createGain();
    fold.channelCount = 1;
    fold.channelCountMode = 'explicit';
    fold.channelInterpretation = 'speakers';
    source.connect(gain).connect(fold);
    const into = merger();
    for (const channel of ROUTES[slot]) fold.connect(into, 0, channel);
    const begins = onGrid(at + wait);
    gain.gain.setValueAtTime(0, begins);
    gain.gain.linearRampToValueAtTime(spread(slot), begins + FADE_IN);
    source.start(begins, onGrid(from));
    const next = { source, gain, fold, item, startAt: begins, offset: from };
    const mine = group;
    mine.voices.set(slot, next);
    mine.end = Math.max(mine.end, refAt + wait + item.buffer.duration - from);
    source.onended = () => {
      source.disconnect();
      gain.disconnect();
      fold.disconnect();
      if (mine.voices.get(slot) !== next) return;
      mine.voices.delete(slot);
      if (mine.voices.size || group !== mine) return;
      group = null;
      offset = 0;
      onChange('ended');
    };
  }

  function gather(at, refAt) {
    group = { startAt: at, offset: refAt, end: refAt, voices: new Map() };
    for (const slot of SLOTS) if (slots.has(slot)) route(slot, at, refAt);
    if (!group.voices.size) { group = null; offset = 0; }
  }

  function halt(at) {
    if (voice) release(voice, at);
    voice = null;
    if (cycle) for (const old of cycle.passes) if (old.source && old.end > at) release(old, at);
    cycle = null;
    if (group) for (const old of group.voices.values()) release(old, at);
    group = null;
  }

  function begin(at, from) {
    if (listen === 'together') gather(at, from);
    else if (replay.on) { if (!cycleFrom(at, active, from)) offset = from; }
    else voice = start(entry(), at, from);
  }

  // Restart one column on the shared clock, for a new mix or tempo copy.
  function reroute(slot) {
    if (!group) return;
    const at = io.context.currentTime + LEAD;
    const here = position(at);
    const old = group.voices.get(slot);
    if (old) { group.voices.delete(slot); release(old, at); }
    if (slots.has(slot)) route(slot, at, here);
  }

  // A voice that has not started yet keeps its fade-in from silence; a playing one glides to the new level.
  function aim(old, target) {
    const param = old.gain.gain;
    const now = io.context.currentTime;
    if (old.startAt > now) {
      param.cancelScheduledValues(now);
      param.setValueAtTime(0, old.startAt);
      param.linearRampToValueAtTime(target, old.startAt + FADE_IN);
      return;
    }
    if (param.cancelAndHoldAtTime) param.cancelAndHoldAtTime(now);
    else param.cancelScheduledValues(now);
    param.setTargetAtTime(target, now, 0.01);
  }

  function relevel() {
    if (voice) voice.gain.gain.setTargetAtTime(level(voice.item), io.context.currentTime, 0.01);
    if (group) for (const [slot, old] of group.voices) aim(old, spread(slot));
  }

  // Move the audible voice to another mix at the position it reaches at `at`.
  function hand(next, at) {
    const from = voice.item;
    const here = position(at);
    const to = from === next ? here : alignedTime(here, from, next, mode);
    release(voice, at);
    voice = to < next.buffer.duration ? start(next, at, to) : null;
    if (!voice) offset = 0;
  }

  // Together, the chosen column is the reference: the clock reads its bars and seconds.
  function regroup(previous, next) {
    const at = io.context.currentTime + LEAD;
    const here = position(at);
    halt(at);
    gather(at, previous && previous !== next ? Math.min(alignedTime(here, previous, next, mode), next.buffer.duration) : here);
  }

  function choose(slot) {
    const next = slots.get(slot);
    if (!next) throw new Error('Pane ' + slot + ' is empty.');
    if (cycle) {
      recycle(slot);
      onChange('switch');
      return;
    }
    const previous = entry();
    if (voice) hand(next, io.context.currentTime + LEAD);
    else if (!group && previous && previous !== next) offset = Math.min(alignedTime(offset, previous, next, mode), next.buffer.duration);
    active = slot;
    if (group) regroup(previous, next);
    onChange('switch');
  }

  return {
    get active() { sweep(); return active; },
    get playing() { return Boolean(voice || group || cycle); },
    get mode() { return mode; },
    get matched() { return matched; },
    get listen() { return listen; },
    get muted() { return SLOTS.filter((slot) => muted.has(slot)); },
    get replay() { return { ...replay }; },
    entries: () => new Map(slots),
    position(at) { sweep(); return position(at); },
    level: () => { sweep(); return entry() ? level(entry()) : 1; },
    // The selected bars as a version's own song bars: the same bars in bar-and-beat mode,
    // the bars it reaches in the same seconds in seconds mode.
    passage(slot) {
      const item = slots.get(slot);
      if (!item) return null;
      const { from, to } = span(item);
      return { from: (item.startBar || 0) + from / perBar(item), to: (item.startBar || 0) + to / perBar(item) };
    },
    // The bar a column is at while heard together (its own tempo when it drifts).
    barOf(slot) {
      const old = group?.voices.get(slot);
      if (!old) return null;
      return barAt(Math.min(old.item.buffer.duration, old.offset + Math.max(0, io.context.currentTime - old.startAt)), old.item);
    },
    heard(slot) { sweep(); return slots.has(slot) && (listen === 'together' ? !muted.has(slot) : slot === active); },
    // What a column plays together: its own mix, or a pitch-kept copy at the reference tempo.
    plays(slot) { return slots.has(slot) ? playable(slot) : null; },
    gain(slot) { return listen === 'together' ? spread(slot) : slot === active ? this.level() : 0; },
    assign(slot, item) {
      if (!SLOTS.includes(slot)) throw new Error('Choose pane A, B or C.');
      sweep();
      const replaced = slots.get(slot);
      slots.set(slot, item);
      if (cycle) recycle(active);
      else if (active === slot && replaced && voice) hand(item, io.context.currentTime + LEAD);
      else if (active === slot && replaced && group) regroup(replaced, item);
      else if (active === slot && replaced) offset = Math.min(alignedTime(offset, replaced, item, mode), item.buffer.duration);
      else if (group) reroute(slot);
      if (!active) active = slot;
      relevel();
      onChange('assign');
    },
    // A pitch-kept copy of a column's mix at another tempo (`of` is the original entry).
    lock(slot, copy) {
      if (copy) locked.set(slot, copy);
      else locked.delete(slot);
      if (group && slots.has(slot) && slot !== active) reroute(slot);
      onChange('lock');
    },
    clear(slot) {
      if (!slots.has(slot)) return;
      sweep();
      if (cycle) {
        const at = io.context.currentTime + LEAD;
        const was = current(at).item;
        const here = position(at);
        halt(at);
        slots.delete(slot);
        locked.delete(slot);
        const next = active === slot ? SLOTS.find((other) => slots.has(other)) : active;
        active = next || null;
        offset = 0;
        if (next) cycleFrom(at, next, was === slots.get(next) ? here : alignedTime(here, was, slots.get(next), mode));
        relevel();
        onChange('clear');
        return;
      }
      if (active === slot) {
        const rest = SLOTS.find((other) => other !== slot && slots.has(other));
        if (rest) choose(rest);
        else this.pause();
      }
      slots.delete(slot);
      locked.delete(slot);
      const old = group?.voices.get(slot);
      if (old) { group.voices.delete(slot); release(old, io.context.currentTime); }
      if (active === slot) active = null;
      relevel();
      onChange('clear');
    },
    choose,
    async play() {
      const item = entry();
      if (!item || voice || group || cycle) return;
      if (io.context.state === 'suspended') await io.context.resume();
      if (voice || group || cycle || entry() !== item) return;
      begin(io.context.currentTime + (replay.on && listen === 'switch' ? START : 0.005), offset >= item.buffer.duration ? 0 : offset);
      onChange('play');
    },
    pause() {
      if (!voice && !group && !cycle) return;
      sweep();
      offset = position();
      halt(io.context.currentTime);
      onChange('pause');
    },
    seek(seconds) {
      sweep();
      const item = entry();
      if (!item || !Number.isFinite(seconds) || seconds < 0) throw new Error('Invalid playback position.');
      const to = Math.min(seconds, item.buffer.duration);
      if (cycle) {
        const at = io.context.currentTime + LEAD;
        halt(at);
        cycleFrom(at, active, to);
      } else if (voice) {
        const at = io.context.currentTime + LEAD;
        release(voice, at);
        voice = to < item.buffer.duration ? start(item, at, to) : null;
      } else if (group) {
        const at = io.context.currentTime + LEAD;
        halt(at);
        gather(at, to);
      }
      offset = to;
      onChange('seek');
    },
    seekBar(bar) {
      sweep();
      const item = entry();
      if (item) this.seek(secondsAtBar(bar, item));
    },
    setMode(next) {
      if (!['beats', 'seconds'].includes(next)) throw new Error('Choose beats or seconds.');
      const changed = next !== mode;
      sweep();
      mode = next;
      if (changed && group) regroup(null, entry());
      else if (changed && cycle) recycle();
      onChange('settings');
    },
    setMatched(next) {
      matched = Boolean(next);
      if (cycle) recycle();
      relevel();
      onChange('settings');
    },
    setListen(next) {
      if (!LISTEN.includes(next)) throw new Error('Choose switch or together.');
      if (next === listen) return;
      sweep();
      if (next === 'together') replay = { ...replay, on: false };
      const playing = Boolean(voice || group || cycle);
      const at = playing ? io.context.currentTime + LEAD : 0;
      const here = playing ? position(at) : offset;
      if (playing) halt(at);
      listen = next;
      if (playing && entry()) begin(at, here);
      else offset = here;
      onChange('settings');
    },
    // Turn replay on or off, or choose its bars (song bars counted from 0, `to` exclusive).
    setReplay(change) {
      const next = { ...replay, ...change };
      if (typeof next.on !== 'boolean') throw new Error('replay must be on or off.');
      if (!Number.isFinite(next.from) || !Number.isFinite(next.to) || next.from < 0 || next.to <= next.from) throw new Error('Choose a passage that ends after it starts.');
      if (next.on && listen === 'together') throw new Error('Replay plays one version at a time. Choose One at a time first.');
      sweep();
      const playing = Boolean(voice || cycle);
      const at = io.context?.currentTime + LEAD;
      if (playing) {
        const here = position(at);
        if (cycle) active = current(at).slot;
        halt(at);
        replay = next;
        const item = entry();
        if (replay.on) begin(at, here);
        else if (here < item.buffer.duration) voice = start(item, at, here);
        else offset = 0;
      } else {
        replay = next;
        const item = entry();
        if (replay.on && item) {
          const { from, to } = span(item);
          if (offset < from || offset >= to) offset = Math.min(Math.max(0, from), item.buffer.duration);
        }
      }
      onChange('replay');
    },
    setMuted(list) {
      if (!Array.isArray(list) || list.some((slot) => !SLOTS.includes(slot))) throw new Error('Mute panes A, B or C.');
      muted.clear();
      for (const slot of list) muted.add(slot);
      relevel();
      onChange('settings');
    },
    dispose() {
      if (voice || group || cycle) halt(io.context.currentTime);
      bus?.node.disconnect();
      bus = null;
      slots.clear();
      locked.clear();
      active = null;
    },
  };
}
