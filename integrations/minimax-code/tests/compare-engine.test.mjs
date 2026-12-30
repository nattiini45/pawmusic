// The A/B/C transport keeps one audible voice and hands over on the audio clock.
import assert from 'node:assert/strict';
import test from 'node:test';
import { barAt, createCompareEngine, secondsAtBar, sharedTimeline } from '../miniapp/client/compare-engine.js';
import { matchGain } from '../miniapp/client/version-time.js';

function fakeContext() {
  const voices = [];
  const param = () => {
    const events = [];
    return { events, value: 0, setValueAtTime: (v, t) => events.push(['set', v, t]), linearRampToValueAtTime: (v, t) => events.push(['ramp', v, t]),
      setTargetAtTime: (v, t, c) => events.push(['target', v, t, c]), cancelScheduledValues: (t) => events.push(['cancel', t]) };
  };
  const context = {
    currentTime: 10, state: 'running', resume: async () => {}, voices,
    createGain: () => ({ gain: param(), connect: (node) => node, disconnect() {} }),
    createBufferSource() {
      const voice = { buffer: null, onended: null, connect: (node) => node, disconnect() {}, start(at, from, duration) { voice.at = at; voice.from = from; voice.duration = duration; }, stop(at) { voice.stopAt = at; } };
      voices.push(voice);
      return voice;
    },
  };
  return context;
}
const mix = (bpm, seconds, lufs, extra = {}) => ({ bpm, meter: [4, 4], startBar: 0, lufs, buffer: { duration: seconds }, ...extra });

test('a switch while playing lands on the same bar and beat at native tempo', async () => {
  const context = fakeContext();
  const engine = createCompareEngine({ context, output: {} });
  engine.assign('A', mix(120, 40, -12));
  engine.assign('B', mix(90, 50, -9));
  assert.equal(engine.active, 'A');
  engine.seekBar(4.5);
  assert.equal(engine.position(), 9);
  await engine.play();
  context.currentTime = 12;
  engine.choose('B');
  const [first, second] = context.voices;
  const at = second.at;
  assert.ok(at > context.currentTime && at - context.currentTime < 0.05, 'scheduled just ahead on the audio clock');
  assert.ok(Math.abs(first.stopAt - (at + 0.03)) < 1e-9, 'the old voice stops right after the handover');
  const reached = 9 + (at - first.at);
  assert.ok(Math.abs(barAt(reached, mix(120, 40, -12)) - barAt(second.from, mix(90, 50, -9))) < 1e-9);
  assert.equal(engine.active, 'B');
  assert.equal(context.voices.filter((v) => v.stopAt === undefined).length, 1, 'one voice audible');
  engine.setMode('seconds');
  context.currentTime = 13;
  engine.choose('A');
  assert.ok(Math.abs(context.voices[2].from - (second.from + (context.voices[2].at - at))) < 1e-9, 'seconds mode keeps elapsed time');
});

test('level matching only attenuates and can be switched off', async () => {
  const context = fakeContext();
  const engine = createCompareEngine({ context, output: {} });
  engine.assign('A', mix(120, 10, -14));
  engine.assign('B', mix(120, 10, -8));
  engine.choose('B');
  assert.ok(Math.abs(20 * Math.log10(engine.level()) + 6) < 1e-9);
  engine.setMatched(false);
  assert.equal(engine.level(), 1);
  engine.choose('A');
  engine.setMatched(true);
  assert.equal(engine.level(), 1);
});

test('replacing or clearing the audible pane never leaves two voices or a silent wrong pane', async () => {
  const context = fakeContext();
  const engine = createCompareEngine({ context, output: {} });
  engine.assign('A', mix(100, 20, -10));
  engine.assign('C', mix(100, 20, -10));
  await engine.play();
  context.currentTime = 11;
  engine.assign('A', mix(100, 20, -11, { audio: 'new' }));
  assert.equal(context.voices.length, 2);
  assert.equal(context.voices.filter((v) => v.stopAt === undefined).length, 1);
  engine.clear('A');
  assert.equal(engine.active, 'C');
  assert.equal(context.voices.filter((v) => v.stopAt === undefined).length, 1);
  engine.clear('C');
  assert.equal(engine.active, null);
  assert.equal(engine.playing, false);
  assert.throws(() => engine.choose('B'), /empty/);
});

test('bars and seconds convert both ways with a loop start bar', () => {
  const item = mix(96, 30, -10, { startBar: 4, meter: [3, 4] });
  assert.ok(Math.abs(barAt(secondsAtBar(6.5, item), item) - 6.5) < 1e-9);
  assert.equal(secondsAtBar(4, item), 0);
});

test('the audio context may be created after the engine, on the first user gesture', async () => {
  const audio = { context: null, output: null };
  const engine = createCompareEngine({ get context() { return audio.context; }, get output() { return audio.output; } });
  audio.context = fakeContext();
  audio.output = {};
  engine.assign('A', mix(96, 20, -12));
  engine.seekBar(2);
  await engine.play();
  assert.equal(audio.context.voices.length, 1);
  assert.equal(engine.position(), 5);
});

test('closing before any audio context exists reports the paused position and disposes cleanly', () => {
  const engine = createCompareEngine({ get context() { return null; }, get output() { return null; } });
  assert.equal(engine.position(), 0);
  engine.dispose();
  assert.equal(engine.active, null);
});

test('columns share one song-bar origin, so a click halfway across a loop excerpt seeks halfway into it', () => {
  const loop = mix(120, 8, -12, { startBar: 4 });
  const line = sharedTimeline([loop]);
  assert.deepEqual(line, { origin: 4, bars: 4 });
  assert.equal(secondsAtBar(line.origin + 0.5 * line.bars, loop), 4);
  const whole = mix(96, 20, -12);
  const both = sharedTimeline([loop, whole]);
  assert.equal(both.origin, 0);
  assert.equal((barAt(0, loop) - both.origin) / both.bars, 4 / both.bars, 'the excerpt starts at its own bar in the shared timeline');
});

function routedContext() {
  const context = fakeContext();
  context.links = [];
  const node = (kind) => {
    const it = { kind, gain: { events: [], value: 1, setValueAtTime: (v, t) => it.gain.events.push(['set', v, t]), linearRampToValueAtTime: (v, t) => it.gain.events.push(['ramp', v, t]),
      setTargetAtTime: (v, t, c) => it.gain.events.push(['target', v, t, c]), cancelScheduledValues: (t) => it.gain.events.push(['cancel', t]) },
    connect: (to, output = 0, input = 0) => { context.links.push({ from: it, to, input }); return to; }, disconnect() {} };
    return it;
  };
  context.createGain = () => node('gain');
  context.createChannelMerger = (n) => Object.assign(node('merger'), { inputs: n });
  const plain = context.createBufferSource.bind(context);
  context.createBufferSource = () => Object.assign(plain(), { connect(to) { context.links.push({ from: this, to, input: 0 }); return to; } });
  return context;
}
const last = (param) => param.events.filter(([kind]) => kind !== 'cancel').at(-1)[1];

test('together folds each column to mono and routes A left, B to both ears and C right, below full scale', async () => {
  const context = routedContext();
  const output = { kind: 'out' };
  const engine = createCompareEngine({ context, output });
  assert.equal(engine.listen, 'switch', 'one at a time stays the default');
  for (const slot of ['A', 'B', 'C']) engine.assign(slot, mix(100, 20, -10, { buffer: { duration: 20, slot } }));
  engine.setListen('together');
  await engine.play();
  assert.equal(context.voices.length, 3, 'all three columns start on the same clock');
  assert.equal(new Set(context.voices.map((v) => v.at)).size, 1);
  const merger = context.links.find((link) => link.to.kind === 'merger').to;
  assert.ok(context.links.some((link) => link.from === merger && link.to === output));
  const folds = context.links.filter((link) => link.to === merger);
  const ears = {};
  for (const { from, input } of folds) {
    assert.equal(from.channelCount, 1);
    assert.equal(from.channelCountMode, 'explicit');
    assert.equal(from.channelInterpretation, 'speakers');
    const source = context.voices.find((v) => context.links.some((l) => l.from === v && context.links.some((g) => g.from === l.to && g.to === from)));
    (ears[source.buffer.slot] ||= []).push(input);
  }
  assert.deepEqual(ears, { A: [0], B: [0, 1], C: [1] });
  const gains = context.links.filter((link) => context.voices.includes(link.from)).map((link) => last(link.to.gain));
  const [a, b, c] = gains;
  assert.ok(Math.abs(a - 1 / (1 + Math.SQRT1_2)) < 1e-12 && Math.abs(c - a) < 1e-12);
  assert.ok(Math.abs(b - a * Math.SQRT1_2) < 1e-12, 'B is 3 dB lower per ear because it is in both');
  assert.ok(a + b <= 1 + 1e-12, 'each ear sums to no more than full scale even for identical versions');
});

test('every voice starts on a whole sample at a whole-sample offset, so playback is never interpolated', async () => {
  const onGrid = (t) => Math.abs(t * 44100 - Math.round(t * 44100)) < 1e-6;
  for (const listen of ['switch', 'together']) {
    const context = routedContext();
    context.sampleRate = 44100;
    context.currentTime = 1023.9 / 44100;
    const engine = createCompareEngine({ context, output: {} });
    engine.assign('A', mix(120, 40, -12, { buffer: { duration: 40 } }));
    engine.assign('B', mix(90, 50, -9, { buffer: { duration: 50 } }));
    engine.assign('C', mix(100, 50, -9, { buffer: { duration: 50 } }));
    engine.setListen(listen);
    await engine.play();
    context.currentTime = 2047.9 / 44100;
    engine.seek(3.3333);
    if (listen === 'switch') engine.choose('B');
    assert.ok(context.voices.length >= 3);
    for (const voice of context.voices) {
      assert.ok(onGrid(voice.at), listen + ': starts at ' + voice.at * 44100 + ' samples');
      assert.ok(onGrid(voice.from), listen + ': reads from ' + voice.from * 44100 + ' samples');
      const [kind, value, when] = context.links.find((link) => link.from === voice).to.gain.events[0];
      assert.ok(kind === 'set' && value === 0 && when <= voice.at, listen + ': silent from the first sample, not at the default gain of 1');
      assert.equal(context.links.find((link) => link.from === voice).to.gain.value, 0, listen + ': the gain is 0 before any scheduled event');
    }
  }
});

test('together keeps one clock through mute, seek and back to one at a time', async () => {
  const context = routedContext();
  const engine = createCompareEngine({ context, output: {} });
  engine.assign('A', mix(100, 20, -10));
  engine.assign('B', mix(100, 20, -10));
  engine.setListen('together');
  engine.setMuted(['B']);
  await engine.play();
  const started = context.voices.length;
  assert.equal(engine.heard('B'), false);
  context.currentTime = 12;
  engine.setMuted([]);
  assert.equal(context.voices.length, started, 'unmuting fades the running voice in, no restart');
  assert.equal(engine.heard('B'), true);
  engine.seek(4);
  const seeked = context.voices.slice(started);
  assert.equal(seeked.length, 2);
  assert.ok(seeked.every((v) => v.from === 4 && v.at === seeked[0].at));
  context.currentTime = 13;
  const at = context.currentTime + 0.025;
  const here = engine.position(at);
  engine.setListen('switch');
  const alone = context.voices.at(-1);
  assert.ok(Math.abs(alone.from - here) < 1e-9, 'one at a time resumes where together was');
  assert.equal(context.voices.filter((v) => v.stopAt === undefined).length, 1, 'one stereo voice again');
});

test('together in bar-and-beat mode plays a pitch-kept copy at the clock tempo, seconds mode the original', async () => {
  const context = routedContext();
  const engine = createCompareEngine({ context, output: {} });
  const a = mix(100, 20, -10);
  const c = mix(96, 20.8, -10);
  engine.assign('A', a);
  engine.assign('C', c);
  engine.setListen('together');
  assert.equal(engine.plays('C'), c, 'no copy yet: C would drift');
  const copy = { ...c, bpm: 100, buffer: { duration: 20 * 0.96 * 20.8 / 20 }, of: c };
  engine.lock('C', copy);
  assert.equal(engine.plays('C'), copy);
  engine.seekBar(3);
  await engine.play();
  const [, voiceC] = context.voices.slice(-2);
  assert.equal(voiceC.buffer, copy.buffer);
  assert.ok(Math.abs(barAt(voiceC.from, copy) - 3) < 1e-9, 'C starts on the same bar as the clock');
  context.currentTime = 15;
  engine.setMode('seconds');
  const [ownA, ownC] = context.voices.slice(-2);
  assert.equal(ownC.buffer, c.buffer, 'seconds mode uses the original tempo');
  assert.equal(ownA.from, ownC.from);
  engine.assign('C', mix(96, 20.8, -10));
  engine.setMode('beats');
  assert.notEqual(engine.plays('C').bpm, 100, 'a copy of a replaced mix is never used');
});

test('a column whose loop excerpt starts later waits for the clock to reach its first bar', async () => {
  const context = routedContext();
  const engine = createCompareEngine({ context, output: {} });
  engine.assign('A', mix(120, 16, -10));
  engine.assign('B', mix(120, 4, -10, { startBar: 4 }));
  engine.setListen('together');
  await engine.play();
  const [whole, loop] = context.voices;
  assert.equal(loop.from, 0);
  assert.ok(Math.abs(loop.at - whole.at - 8) < 1e-9, 'bar 5 starts 8 s in at 120 BPM');
});

test('changing levels while a later column waits keeps its fade-in from silence', async () => {
  const context = routedContext();
  const engine = createCompareEngine({ context, output: {} });
  engine.assign('A', mix(120, 16, -10));
  engine.assign('B', mix(120, 4, -10, { startBar: 4 }));
  engine.setListen('together');
  await engine.play();
  const waiting = context.voices[1];
  const gain = context.links.find((link) => link.from === waiting).to.gain;
  context.currentTime = 11;
  engine.setMatched(false);
  engine.setMuted(['A']);
  const after = gain.events.slice(gain.events.findLastIndex(([kind]) => kind === 'cancel') + 1);
  assert.deepEqual(after[0], ['set', 0, waiting.at], 'still silent until it starts: ' + JSON.stringify(after));
  assert.equal(after[1][0], 'ramp');
  assert.ok(Math.abs(after[1][2] - waiting.at - 0.012) < 1e-9);
});

const RATE = 44100;
const whole = (t) => Math.abs(t * RATE - Math.round(t * RATE)) < 1e-6;
const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, why + ': ' + a + ' vs ' + b);
const gainOf = (context, voice) => context.links.find((link) => link.from === voice).to.gain;
function replayRig(...items) {
  const context = routedContext();
  context.sampleRate = RATE;
  context.currentTime = 1000.3 / RATE;
  const engine = createCompareEngine({ context, output: { kind: 'out' } });
  for (const [slot, item] of items) engine.assign(slot, item);
  return { context, engine };
}
// Each pass is silent outside its own window and fades over 3 ms at both edges.
function assertPass(context, voice, level, why) {
  const end = voice.at + voice.duration;
  assert.deepEqual(gainOf(context, voice).events, [['set', 0, voice.at], ['ramp', level, voice.at + 0.003], ['set', level, end - 0.003], ['ramp', 0, end]], why);
}

test('replay is off by default and plays the selected bars in A, then B, then C, back to back on whole samples', async () => {
  const a = mix(96, 20, -12);
  const b = mix(100, 20, -9);
  const c = mix(96, 20, -10);
  const { context, engine } = replayRig(['A', a], ['B', b], ['C', c]);
  assert.equal(engine.replay.on, false, 'replay stays off until chosen');
  engine.setReplay({ on: true, from: 3, to: 4 });
  await engine.play();
  const passes = context.voices;
  assert.ok(passes.length >= 4, 'at least one pass of each version is scheduled ahead');
  const items = [a, b, c];
  const levels = items.map((item) => matchGain(item, items));
  let previous = null;
  for (const [index, voice] of passes.entries()) {
    const item = items[index % 3];
    assert.equal(voice.buffer, item.buffer, 'pass ' + index + ' plays ' + 'ABC'[index % 3]);
    assert.ok(whole(voice.at) && whole(voice.from) && whole(voice.duration), 'pass ' + index + ' is sample-exact');
    near(voice.from, Math.round(secondsAtBar(3, item) * RATE) / RATE, 'pass ' + index + ' starts at bar 4 of its own version');
    near(voice.duration, Math.round(4 * 60 / item.bpm * RATE) / RATE, 'pass ' + index + ' lasts one bar at its own tempo');
    if (previous) near(voice.at, previous.at + previous.duration, 'pass ' + index + ' starts as the previous one ends, never overlapping it');
    assertPass(context, voice, levels[index % 3], 'pass ' + index);
    previous = voice;
  }
  context.currentTime = passes[1].at + 0.1;
  assert.equal(engine.active, 'B', 'the version being heard is the active pane');
  assert.equal(engine.heard('B'), true);
  assert.equal(engine.heard('A'), false);
  near(engine.position(), passes[1].from + 0.1, 'the clock reads B\u2019s own bars');
  near(engine.gain('B'), levels[1], 'B plays at its one-at-a-time level');
});

test('seconds mode replays the same seconds in every version', async () => {
  const a = mix(96, 20, -12);
  const b = mix(100, 20, -12);
  const { context, engine } = replayRig(['A', a], ['B', b]);
  engine.setMode('seconds');
  engine.setReplay({ on: true, from: 3, to: 4 });
  await engine.play();
  const [first, second, third] = context.voices;
  assert.deepEqual([first.buffer, second.buffer, third.buffer], [a.buffer, b.buffer, a.buffer]);
  for (const voice of [first, second, third]) {
    near(voice.from, 7.5, 'the window of A\u2019s bar 4');
    near(voice.duration, 2.5, 'the same length');
  }
  near(third.at, second.at + 2.5, 'B fills the same seconds');
});

test('replay skips empty panes and leaves a rest where a version has no audio for the selected bars', async () => {
  const a = mix(120, 20, -10);
  const b = mix(120, 4, -10, { startBar: 3 });
  const c = mix(120, 7, -10);
  const { context, engine } = replayRig(['A', a], ['B', b], ['C', c]);
  engine.setReplay({ on: true, from: 2, to: 4 });
  await engine.play();
  const [pa, pb, pc, again] = context.voices;
  near(pa.from, 4, 'A from bar 3');
  near(pa.duration, 4, 'A for two bars');
  near(pb.at, pa.at + 4 + 2, 'B begins with a one-bar rest: its excerpt starts at bar 4');
  near(pb.from, 0, 'B from its first sample');
  near(pb.duration, 2, 'B plays the bar it has');
  near(pc.at, pa.at + 8, 'C starts when B\u2019s two bars are over');
  near(pc.from, 4, 'C from bar 3');
  near(pc.duration, 3, 'C plays until its audio ends');
  near(again.at, pc.at + 4, 'then a one-second rest, so every pass keeps its length');
  assert.equal(again.buffer, a.buffer);
  for (const voice of [pa, pb, pc, again]) assertPass(context, voice, 1, 'edges of ' + voice.at);

  const { context: other, engine: gaps } = replayRig(['A', a], ['C', c]);
  gaps.setReplay({ on: true, from: 2, to: 4 });
  await gaps.play();
  assert.deepEqual(other.voices.slice(0, 3).map((voice) => voice.buffer), [a.buffer, c.buffer, a.buffer], 'the empty pane B is skipped');

  const { context: none, engine: silent } = replayRig(['C', c]);
  silent.setReplay({ on: true, from: 8, to: 9 });
  await silent.play();
  assert.equal(none.voices.length, 0, 'nothing plays when no version has audio there');
  assert.equal(silent.playing, false);
});

test('switching by hand during replay jumps the cycle to that pane at the same musical position', async () => {
  const a = mix(120, 20, -10);
  const b = mix(120, 20, -10);
  const c = mix(120, 20, -10);
  const { context, engine } = replayRig(['A', a], ['B', b], ['C', c]);
  engine.setReplay({ on: true, from: 2, to: 4 });
  await engine.play();
  const scheduled = [...context.voices];
  const start = scheduled[0].at;
  context.currentTime = start + 1;
  engine.choose('C');
  for (const voice of scheduled.slice(1)) assert.ok(voice.stopAt <= voice.at, 'every later pass is cancelled before it starts');
  assert.ok(scheduled[0].stopAt < start + 1.1, 'A is released');
  const [jump, after] = context.voices.slice(scheduled.length);
  assert.equal(jump.buffer, c.buffer);
  near(jump.from, 4 + (jump.at - start), 'C picks up where A was');
  near(jump.at + jump.duration, start + 4, 'C finishes the passage');
  assert.equal(after.buffer, a.buffer, 'then the cycle carries on after C');
  near(after.at, start + 4, 'with no gap');
  assert.equal(engine.active, 'C');

  context.currentTime = jump.at + 0.5;
  engine.pause();
  near(engine.position(), jump.from + 0.5, 'pause holds the place');
  assert.ok(context.voices.every((voice) => voice.stopAt !== undefined), 'nothing keeps playing');
  const count = context.voices.length;
  await engine.play();
  const resumed = context.voices[count];
  assert.equal(resumed.buffer, c.buffer);
  near(resumed.from, jump.from + 0.5, 'play resumes inside the pass');
  assert.equal(context.voices[count + 1].buffer, a.buffer);

  context.currentTime = resumed.at + 0.2;
  const before = context.voices.length;
  engine.seek(1);
  const outside = context.voices[before];
  assert.equal(outside.buffer, c.buffer);
  near(outside.from, 4, 'a seek outside the passage restarts the pass from its first bar');
  const inside = context.voices.length;
  engine.seek(6.5);
  assert.equal(context.voices[inside].buffer, c.buffer);
  near(context.voices[inside].from, 6.5, 'a seek inside it plays from there');
  near(context.voices[inside].duration, 1.5, 'to the end of the passage');
});

test('replay keeps scheduling further passes as each one ends and stops on pause', async () => {
  const a = mix(120, 20, -10);
  const b = mix(100, 20, -10);
  const { context, engine } = replayRig(['A', a], ['B', b]);
  engine.setReplay({ on: true, from: 1, to: 2 });
  await engine.play();
  for (let round = 0; round < 6; round++) {
    const playing = context.voices.find((voice) => voice.at + voice.duration > context.currentTime + 1e-9);
    context.currentTime = playing.at + playing.duration;
    playing.onended?.();
  }
  const order = context.voices.map((voice) => (voice.buffer === a.buffer ? 'A' : 'B')).join('');
  assert.match(order, /^(AB)+A?$/, order);
  assert.ok(context.voices.length >= 8, 'the cycle keeps going until paused');
  for (let index = 1; index < context.voices.length; index++) {
    const [one, two] = [context.voices[index - 1], context.voices[index]];
    near(two.at, one.at + one.duration, 'pass ' + index + ' is contiguous');
  }
  assert.ok(context.voices.at(-1).at > context.currentTime + 1, 'passes are scheduled ahead of the clock');
  engine.pause();
  assert.equal(engine.playing, false);
  for (const voice of context.voices) {
    if (voice.at + voice.duration <= context.currentTime) continue;
    assert.ok(voice.stopAt !== undefined && (voice.at <= context.currentTime || voice.stopAt <= voice.at), 'the playing pass is released and later passes never start');
  }
});

test('replay plays one version at a time: Together turns it off and it cannot start in Together', async () => {
  const a = mix(120, 20, -10);
  const b = mix(120, 20, -10);
  const { context, engine } = replayRig(['A', a], ['B', b]);
  assert.throws(() => engine.setReplay({ on: true, from: 2, to: 2 }), /ends after it starts/);
  engine.setReplay({ on: true, from: 2, to: 3 });
  near(engine.position(), 4, 'turning replay on moves a paused playhead to the passage');
  await engine.play();
  context.currentTime += 0.5;
  engine.setListen('together');
  assert.equal(engine.replay.on, false);
  assert.equal(engine.listen, 'together');
  assert.throws(() => engine.setReplay({ on: true }), /one version at a time/);
  engine.setListen('switch');
  engine.setReplay({ on: true });
  context.currentTime += 0.5;
  const here = engine.position(context.currentTime + 0.025);
  const count = context.voices.length;
  engine.setReplay({ on: false });
  const alone = context.voices.slice(count);
  assert.equal(alone.length, 1, 'one stereo voice continues');
  assert.equal(alone[0].duration, undefined, 'and plays on past the passage');
  near(alone[0].from, Math.round(here * RATE) / RATE, 'from the same place');
  assert.equal(engine.replay.from, 2, 'the passage is kept');
});

test('replay schedules its first pass far enough ahead that the audio thread has not passed it', async () => {
  const { context, engine } = replayRig(['A', mix(120, 20, -10)], ['B', mix(120, 20, -10)]);
  engine.setReplay({ on: true, from: 2, to: 3 });
  await engine.play();
  const [first] = context.voices;
  assert.ok(first.at - context.currentTime >= 0.1 - 1 / RATE, 'the first pass starts at least 100 ms ahead: ' + (first.at - context.currentTime));
  assertPass(context, first, 1, 'so its 3 ms fade-in is heard');
});
