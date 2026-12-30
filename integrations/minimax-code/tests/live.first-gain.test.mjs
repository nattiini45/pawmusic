// A Live voice must play at its mix level from its first sample. Every start
// (Play, resume, a seek) and every render/preview switch makes new track
// gains; this checks the value those gains have when the voice's audio
// starts, using the Web Audio automation rules for a set value,
// setValueAtTime and setTargetAtTime, and that later mix changes still glide.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const elements = new Map();
const element = (id) => {
  if (!elements.has(id)) elements.set(id, { id, checked: false, style: {}, dataset: {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, append() {} });
  return elements.get(id);
};
globalThis.document = { getElementById: (id) => element(id), createElement: () => element('created'), addEventListener() {}, removeEventListener() {} };

// An AudioParam that keeps its automation events and answers its value at any
// context time the way the Web Audio API computes it.
class Param {
  constructor(value) {
    this.initial = value;
    this.events = [];
  }
  get value() {
    return this.events.length ? this.at(Infinity) : this.initial;
  }
  set value(value) {
    if (this.events.length) throw new Error('The test model sets .value only before automation.');
    this.initial = value;
  }
  setValueAtTime(value, time) {
    this.events.push({ type: 'set', value, time });
    return this;
  }
  setTargetAtTime(value, time, constant) {
    this.events.push({ type: 'target', value, time, constant });
    return this;
  }
  linearRampToValueAtTime(value, time) {
    this.events.push({ type: 'ramp', value, time });
    return this;
  }
  cancelScheduledValues(time) {
    this.events = this.events.filter((event) => event.time < time);
    return this;
  }
  at(t) {
    const events = this.events.map((event, index) => ({ ...event, index })).sort((a, b) => a.time - b.time || a.index - b.index);
    let value = this.initial;
    let from = -Infinity;
    let target = null;
    const advance = (to) => {
      if (target && to > from) value = target.value + (value - target.value) * Math.exp(-(to - from) / target.constant);
      from = to;
    };
    for (const event of events) {
      if (event.time > t) break;
      advance(event.time);
      if (event.type === 'target') target = event;
      else {
        target = null;
        value = event.value;
      }
    }
    advance(t);
    return value;
  }
}

const sources = [];
class FakeContext {
  constructor() { this.state = 'running'; this.currentTime = 1; this.sampleRate = 48000; this.destination = {}; }
  async resume() {}
  createGain() { return { gain: new Param(1), connect() {}, disconnect() {} }; }
  createAnalyser() { return { fftSize: 1024, connect() {}, getFloatTimeDomainData() {} }; }
  createChannelSplitter() { return { connect() {}, disconnect() {} }; }
  createChannelMerger() { return { connect() {}, disconnect() {} }; }
  createBuffer(channels, length, rate) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { length, numberOfChannels: channels, sampleRate: rate, duration: length / rate, data, copyToChannel(arr, ch) { data[ch].set(arr); } };
  }
  createBufferSource() {
    const source = { buffer: null, loop: false, started: null, connect() {}, disconnect() {},
      start(when, offset) { this.started = { when, offset: offset || 0 }; }, stop() {} };
    sources.push(source);
    return source;
  }
}
globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {}, AudioContext: FakeContext };

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { live, setAutomationSource } = await import(pathToFileURL(join(clientDir, 'live.js')).href);
const { notePreview } = await import(pathToFileURL(join(clientDir, 'preview.js')).href);

const STEM = { duration: 8, length: 384000 };
const IDS = ['lead', 'bass', 'pad', 'keys'];

function setup(mix) {
  notePreview.clear();
  sources.length = 0;
  state.songId = 'song';
  state.tag = 'studio';
  state.jobs = [];
  state.song = { song: { bpm: 120, time_signature: [4, 4], bars: 4, loop: {}, tracks: Object.fromEntries(IDS.map((id) => [id, { kind: 'midi', engine: { type: 'synth', name: 'sine', params: {} }, gain_db: 0, pan: 0 }])) } };
  state.mix = new Map(IDS.map((id) => [id, { gain_db: 0, pan: 0, mute: false, solo: false, ...(mix[id] || {}) }]));
  live.ctx = new FakeContext();
  live.out = live.ctx.createGain();
  live.key = 'song|studio';
  live.buffers = new Map(IDS.map((id) => [id, STEM]));
  live.voices = [];
  live.running = false;
}

// The track law: equal-power pan scaled by sqrt(2), so a centred track at 0 dB plays at unity.
function levels(id) {
  const item = state.mix.get(id);
  const anySolo = [...state.mix.values()].some((entry) => entry.solo);
  const on = !item.mute && (!anySolo || item.solo);
  const gain = on ? Math.pow(10, item.gain_db / 20) : 0;
  const theta = ((item.pan + 1) * Math.PI) / 4;
  return [Math.cos(theta) * Math.SQRT2 * gain, Math.sin(theta) * Math.SQRT2 * gain];
}

// The voice that plays a track from now on (a voice fading out of a switch is 'ending').
const voice = (id) => live.voices.find((item) => item.id === id && !item.ending);
const outgoing = (id) => live.voices.find((item) => item.id === id && item.ending);
// A preview handover is scheduled on the first sample frame 40 ms past the clock.
const switchAt = (t) => Math.ceil((t + 0.04) * 48000) / 48000;
const startOf = (v) => (v.preview ? live.startedAt : v.source.started.when);

function assertLevelAt(v, t, label) {
  const [left, right] = levels(v.id);
  assert.equal(v.left.gain.at(t), left, label + ': left gain at ' + t.toFixed(4) + ' s');
  assert.equal(v.right.gain.at(t), right, label + ': right gain at ' + t.toFixed(4) + ' s');
}

const CASES = {
  muted: { bass: { mute: true } },
  'excluded by Solo': { keys: { solo: true } },
  'panned hard left': { bass: { pan: -1 } },
  'panned hard right': { bass: { pan: 1 } },
  'fader at the bottom of its range': { bass: { gain_db: -48 } },
  'boosted and panned': { bass: { gain_db: 6, pan: 0.5 } },
};

for (const [name, mix] of Object.entries(CASES)) {
  test('Play starts a track ' + name + ' at its mix level on its first sample', () => {
    setup(mix);
    assert.equal(live.startVoices(2), true);
    const when = live.startedAt;
    assert.equal(when, 1 + 0.06, 'Play keeps its 60 ms scheduling lead');
    for (const id of IDS) {
      const v = voice(id);
      assert.deepEqual(v.source.started, { when, offset: 2 }, id + ' starts on the transport frame at its offset');
      assertLevelAt(v, when, id);
    }
    live.stopVoices();
  });
}

test('a seek while playing starts the new voices at their mix level', () => {
  setup({ bass: { mute: true }, pad: { pan: 1 }, keys: { gain_db: -48 } });
  live.startVoices(0);
  live.running = true;
  live.ctx.currentTime = 3.5;
  live.seek(5);
  const when = live.startedAt;
  assert.equal(when, 3.5 + 0.06);
  for (const id of IDS) assertLevelAt(voice(id), when, id + ' after the seek');
  live.stopVoices();
});

test('the exact hard-right law leaves a left gain of cos(pi/2)*sqrt(2), about 8.7e-17', () => {
  setup({ bass: { pan: 1 } });
  live.startVoices(0);
  const v = voice('bass');
  const left = v.left.gain.at(live.startedAt);
  assert.equal(left, Math.cos(Math.PI / 2) * Math.SQRT2);
  assert.ok(left > 0 && left < 1e-16);
  assert.equal(v.right.gain.at(live.startedAt), Math.SQRT2);
  live.stopVoices();
});

test('mute, unmute and fader moves while playing still glide with a 15 ms time constant', () => {
  setup({});
  live.startVoices(0);
  live.running = true;
  const v = voice('bass');
  const glide = (t0, from, to, label) => {
    for (const dt of [0, 0.005, 0.015, 0.06]) {
      const want = to + (from - to) * Math.exp(-dt / 0.015);
      for (const side of ['left', 'right']) assert.ok(Math.abs(v[side].gain.at(t0 + dt) - want) < 1e-12, label + ' ' + side + ' at +' + dt * 1000 + ' ms');
    }
  };
  live.ctx.currentTime = 2;
  state.mix.get('bass').mute = true;
  live.apply();
  glide(2, 1, 0, 'mute');
  live.ctx.currentTime = 3;
  state.mix.get('bass').mute = false;
  live.apply();
  glide(3, 0, 1, 'unmute');
  live.ctx.currentTime = 4;
  state.mix.get('bass').gain_db = -6;
  live.apply();
  glide(4, 1, Math.pow(10, -6 / 20), 'fader');
  live.stopVoices();
});

test('a muted track that switches from its render to its edited notes stays silent from the switch on', () => {
  setup({ lead: { mute: true } });
  live.startVoices(0);
  live.running = true;
  live.ctx.currentTime = 2;
  notePreview.edited('lead', [{ beat: 0, dur: 8, pitch: 69, vel: 100, ch: 0, track: 0 }], null);
  live.refreshPreview();
  const v = voice('lead');
  assert.ok(v.preview, 'the edited notes replace the render');
  for (const t of [2, switchAt(2)]) assertLevelAt(v, t, 'preview voice at the switch');
  for (const t of [2, switchAt(2), switchAt(2) + 0.01]) assertLevelAt(outgoing('lead'), t, 'render voice fading out');
  live.stopVoices();
});

test('a muted track that switches back from its notes to its render stays silent from the switch on', () => {
  setup({ lead: { mute: true } });
  notePreview.edited('lead', [{ beat: 0, dur: 8, pitch: 69, vel: 100, ch: 0, track: 0 }], null);
  live.startVoices(0);
  live.running = true;
  assert.ok(voice('lead').preview);
  live.ctx.currentTime = 2;
  notePreview.clear();
  live.refreshPreview();
  const v = voice('lead');
  assert.ok(!v.preview, 'the render plays again');
  assert.equal(v.source.started.when, switchAt(2), 'the render starts at the switch');
  assertLevelAt(v, switchAt(2), 'render voice at the switch');
  for (const t of [2, switchAt(2) + 0.01]) assertLevelAt(outgoing('lead'), t, 'preview voice fading out');
  live.stopVoices();
});

// Building a track's edited notes runs on the main thread while the audio
// thread keeps playing: a switch that starts one voice and then builds another
// track's notes reaches apply() only after the first voice already sounds.
function busyPreview(seconds, run) {
  const play = notePreview.play;
  notePreview.play = function (ctx, ...rest) {
    const player = play.call(this, ctx, ...rest);
    ctx.currentTime += seconds;
    return player;
  };
  try {
    run();
  } finally {
    notePreview.play = play;
  }
}

const NOTES = [{ beat: 0, dur: 8, pitch: 69, vel: 100, ch: 0, track: 0 }];

test('a muted track back on its render stays silent while another track builds its notes in the same switch', () => {
  setup({ lead: { mute: true } });
  notePreview.edited('lead', NOTES, null);
  live.startVoices(0);
  live.running = true;
  live.ctx.currentTime = 2;
  notePreview.clear();
  notePreview.edited('keys', NOTES, null);
  try {
    busyPreview(1024 / 48000, () => live.refreshPreview());
    const v = voice('lead');
    assert.ok(!v.preview && voice('keys').preview, 'lead plays its render again and keys its notes');
    assert.equal(v.source.started.when, switchAt(2), 'the render starts at the switch, scheduled before the notes are built');
    for (const t of [switchAt(2), switchAt(2) + 512 / 48000, switchAt(2) + 1023 / 48000]) assertLevelAt(v, t, 'render voice while keys builds');
  } finally {
    live.stopVoices();
  }
});

test('a preview handover is built muted: the incoming voice opens at zero before its source is connected, and the crossfade ends the old voice on the same frame', () => {
  setup({});
  live.startVoices(0);
  live.running = true;
  live.ctx.currentTime = 2;
  const seen = [];
  const play = notePreview.play;
  notePreview.play = function (ctx, dest, ...rest) {
    seen.push(dest.gain.at(ctx.currentTime));
    return play.call(this, ctx, dest, ...rest);
  };
  try {
    notePreview.edited('lead', NOTES, null);
    live.refreshPreview();
  } finally {
    notePreview.play = play;
  }
  assert.deepEqual(seen, [0], 'the preview is muted before its source connects');
  const v = voice('lead');
  assert.ok(v.preview);
  assert.equal(v.at, switchAt(2), 'the handover is on the first frame 40 ms past the clock');
  assert.equal(v.input.gain.at(switchAt(2)), 0);
  assert.equal(v.input.gain.at(switchAt(2) + 0.01), 1, 'a 10 ms linear crossfade unchanged');
  assert.ok(v.input.gain.events.some((event) => event.type === 'ramp' && event.value === 1 && Math.abs(event.time - (switchAt(2) + 0.01)) < 1e-12), 'the incoming fades in on the 10 ms crossfade');
  const out = outgoing('lead');
  assert.equal(out.input.gain.at(switchAt(2)), 1, 'the old voice plays at full level until the handover frame');
  assert.equal(out.input.gain.at(switchAt(2) + 0.01), 0);
  assert.ok(out.input.gain.events.some((event) => event.type === 'ramp' && event.value === 0 && Math.abs(event.time - (switchAt(2) + 0.01)) < 1e-12), 'the old voice fades out on the same frame');
  live.stopVoices();
});

test('when building the incoming voice runs past its frame, the silent voice is dropped, the old voice plays on, and the next try hands over', () => {
  setup({});
  live.startVoices(0);
  live.running = true;
  live.ctx.currentTime = 2;
  const stems = voice('lead').source;
  const first = { gains: [] };
  let calls = 0;
  const play = notePreview.play;
  notePreview.play = function (ctx, dest, ...rest) {
    calls += 1;
    const player = play.call(this, ctx, dest, ...rest);
    if (calls === 1) {
      first.gains.push(dest.gain);
      ctx.currentTime += 0.03;
    }
    return player;
  };
  let dropped;
  try {
    notePreview.edited('lead', NOTES, null);
    live.refreshPreview();
  } finally {
    notePreview.play = play;
    dropped = first.gains[0];
  }
  assert.equal(calls, 2, 'one dropped try and the committed one');
  assert.equal(dropped.value === 0 || dropped.at(Infinity) === 0, true, 'the dropped voice stays muted, never ramped in');
  assert.ok(dropped.events.every((event) => event.value === 0), 'no gain event of the dropped voice is above zero');
  assert.equal(stems.stopped, undefined, 'the old render was not stopped when the first try missed');
  const v = voice('lead');
  assert.ok(v.preview, 'the second try handed over');
  assert.equal(v.at, Math.ceil((2 + 0.03 + 0.04) * 48000) / 48000, 'on a frame chosen after the first try was dropped');
  assert.equal(live.voices.filter((item) => item.id === 'lead').length, 2, 'only the old and the committed voice remain');
  const out = outgoing('lead');
  assert.equal(out.source, stems);
  assert.equal(out.input.gain.at(v.at + 0.01), 0, 'the old voice fades out at the committed frame, not before');
  live.stopVoices();
});

test('when every try misses the guard, the old voice is never ended, nothing is left behind, and the handover is tried again shortly', async () => {
  setup({});
  live.startVoices(0);
  live.running = true;
  live.ctx.currentTime = 2;
  const stems = voice('lead').source;
  let calls = 0;
  let slow = true;
  const play = notePreview.play;
  notePreview.play = function (ctx, dest, ...rest) {
    calls += 1;
    const player = play.call(this, ctx, dest, ...rest);
    if (slow) ctx.currentTime += 0.04;
    return player;
  };
  try {
    notePreview.edited('lead', NOTES, null);
    live.refreshPreview();
    assert.equal(calls, 3, 'three tries, each dropped');
    assert.deepEqual(live.voices.map((item) => item.id + (item.preview ? ':preview' : ':render') + (item.ending ? ':ending' : '')), ['lead:render', 'bass:render', 'pad:render', 'keys:render'], 'only the old voices remain, none ending');
    assert.equal(voice('lead').source, stems, 'the old render keeps playing');
    assert.equal(stems.stopped, undefined);
    assert.equal(outgoing('lead'), undefined, 'the old voice was never ended');
    assert.equal(notePreview.tracks().includes('lead'), true, 'the track still wants its preview');
    slow = false;
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(calls, 4, 'the deferred try built one more voice');
    const v = voice('lead');
    assert.ok(v.preview && v.at > 2.1, 'and it committed after the clock had moved on');
    assert.equal(live.voices.filter((item) => item.id === 'lead').length, 2, 'no superseded voice is left and none doubled');
    assert.equal(outgoing('lead').source, stems);
  } finally {
    notePreview.play = play;
    live.stop();
  }
});

test('a second edit while a handover is scheduled starts no second voice, and Stop cancels a deferred retry', async () => {
  setup({});
  live.startVoices(0);
  live.running = true;
  live.ctx.currentTime = 2;
  notePreview.edited('lead', NOTES, null);
  live.refreshPreview();
  const v = voice('lead');
  assert.ok(v.preview);
  notePreview.edited('lead', [{ beat: 0, dur: 8, pitch: 71, vel: 100, ch: 0, track: 0 }], null);
  live.refreshPreview();
  assert.equal(voice('lead'), v, 'the scheduled preview voice stays the one playing; its notes update in place');
  assert.equal(live.voices.filter((item) => item.id === 'lead' && !item.ending).length, 1);
  live.stop();
  notePreview.clear();
  live.startVoices(0);
  live.running = true;
  live.ctx.currentTime = 4;
  let calls = 0;
  const play = notePreview.play;
  notePreview.play = function (ctx, dest, ...rest) {
    calls += 1;
    const player = play.call(this, ctx, dest, ...rest);
    ctx.currentTime += 0.04;
    return player;
  };
  try {
    notePreview.edited('lead', NOTES, null);
    live.refreshPreview();
    assert.equal(calls, 3, 'exhausted');
    live.stop();
  } finally {
    notePreview.play = play;
  }
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(calls, 3, 'the deferred retry was cancelled by Stop and no voice revived');
  assert.deepEqual(live.voices, []);
});

test('a previewed track that stops being previewed with no stem ends its voice at the switch, so a later edit previews again', () => {
  setup({});
  notePreview.edited('lead', NOTES, null);
  live.startVoices(0);
  live.running = true;
  const first = voice('lead');
  assert.ok(first.preview);
  live.buffers.delete('lead');
  live.ctx.currentTime = 2;
  state.song.song.tracks.lead.fx = ['drive'];
  live.refreshPreview();
  assert.ok(first.ending, 'the preview voice ends at the switch even though no render stem was loaded');
  assert.equal(first.input.gain.at(2), 1);
  assert.equal(first.input.gain.at(switchAt(2) + 0.01), 0);
  delete state.song.song.tracks.lead.fx;
  live.ctx.currentTime = 3;
  live.refreshPreview();
  const next = voice('lead');
  assert.notEqual(next, first, 'the later edit starts a new preview voice');
  assert.ok(next.preview);
  assert.equal(next.at, switchAt(3));
  live.stopVoices();
});

test('a voice started before apply() opens at the automation value of its own start time and glides from there', () => {
  setup({});
  // -60 dB only from the switch on: the clock reads 2 s and has moved on when the switch is built.
  const automated = (id, at) => (id === 'lead' ? { gain_db: at >= switchAt(2) - 1e-9 && at < switchAt(2) + 0.01 ? -60 : 0, pan: -0.5 } : null);
  notePreview.edited('lead', NOTES, null);
  live.startVoices(0);
  live.running = true;
  live.startedAt = 0;
  live.ctx.currentTime = 2;
  notePreview.clear();
  notePreview.edited('keys', NOTES, null);
  try {
    setAutomationSource(automated);
    busyPreview(1024 / 48000, () => live.refreshPreview());
    setAutomationSource(null);
    const v = voice('lead');
    const theta = ((-0.5 + 1) * Math.PI) / 4;
    const gain = Math.pow(10, -60 / 20);
    for (const t of [switchAt(2), switchAt(2) + 1023 / 48000]) {
      assert.equal(v.left.gain.at(t), Math.cos(theta) * Math.SQRT2 * gain, 'left at ' + t);
      assert.equal(v.right.gain.at(t), Math.sin(theta) * Math.SQRT2 * gain, 'right at ' + t);
    }
  } finally {
    setAutomationSource(null);
    live.stopVoices();
  }
});
