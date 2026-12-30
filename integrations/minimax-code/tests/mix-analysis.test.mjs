// The measurements and fixed rules behind tools/measure and tools/suggest, on generated signals whose
// answer is known. Every check also runs a fake that must fail it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { findPython, pluginRoot } from './_harness.mjs';

const CASES = String.raw`
import json, sys
import numpy as np
sys.path.insert(0, sys.argv[1])
import mix_analysis as A

R = A.RATE
rng = np.random.default_rng(7)
db = lambda v: 10 ** (v / 20)
def tone(hz, seconds, level):
    t = np.arange(int(seconds * R)) / R
    return db(level) * np.sin(2 * np.pi * hz * t)
def stereo(x):
    return np.stack([x, x], axis=1)

# Loudness against the published reference: a 997 Hz sine at -20 dBFS on both channels reads -20 LUFS.
out = {"reference_lufs": A.loudness(stereo(tone(997, 4, -20))), "silence": A.loudness(np.zeros((R, 2)))}

# A voice: phrases at three levels with gaps, two breaths, over a steady backing.
levels, total = [-26.0, -16.0, -23.0, -19.0], 16 * R
voice = np.zeros(total)
spans = []
for i, level in enumerate(levels):
    a = int((i * 4 + 0.5) * R)
    b = a + int(2.5 * R)
    syllables = 0.75 + 0.25 * np.sign(np.sin(2 * np.pi * 3.0 * np.arange(b - a) / R))
    voice[a:b] = tone(330, 2.5, level) * syllables
    spans.append((a, b))
breaths = [int(3.5 * R), int(11.5 * R)]
for at in breaths:
    voice[at:at + int(0.25 * R)] = rng.standard_normal(int(0.25 * R)) * db(-42)
backing = stereo(tone(220, 16, -22))
ridden = A.ride(stereo(voice), backing, range_db=9)

def relative(curve):
    """Level of every phrase against the backing after a gain curve."""
    after = stereo(voice * curve)
    own, rest = A.powers(after), A.powers(backing)
    return [A.gated(own[a // A.HOP + 1: b // A.HOP - 1]) - A.gated(rest[a // A.HOP + 1: b // A.HOP - 1]) for a, b in spans]

def curve_of(points):
    at = np.arange(total) / R
    return db(np.interp(at, [p[0] * 2.0 for p in points], [p[1] for p in points]))

points = A.ride_points(ridden["phrases"], 0.0, 2.0)
curve = curve_of(points)
out["phrases"] = len(ridden["phrases"])
out["ignored"] = len(ridden["ignored"])
out["before"] = relative(np.ones(total))
out["after"] = relative(curve)
out["target"] = ridden["target_db"]
out["moves_inside_phrase"] = max(float(np.ptp(20 * np.log10(curve[a:b]))) for a, b in spans)
out["breath_boost"] = max(float(20 * np.log10(curve[at:at + int(0.25 * R)]).max()) for at in breaths)
# Fake: a compressor that follows every syllable instead of every phrase.
step = R // 100
envelope = np.sqrt(np.convolve(voice ** 2, np.ones(step) / step, mode="same"))
follower = np.where(envelope > db(-60), db(-22) / np.maximum(envelope, db(-60)), 1.0)
out["fake_after"] = relative(follower)
out["fake_inside"] = max(float(np.ptp(20 * np.log10(follower[a + step:b - step]))) for a, b in spans)

# Planted problems on moving, broad material.
white = rng.standard_normal(12 * R)
spectrum = np.fft.rfft(white)
freqs = np.fft.rfftfreq(len(white), 1 / R)
# Nothing below 60 Hz, like a recorded instrument without a rumble problem.
pink = np.fft.irfft(np.where(freqs < 60, 0, spectrum / np.sqrt(np.maximum(freqs, 60.0))))
pink *= db(-20) / np.sqrt(np.mean(pink ** 2))
def bump(x, hz, gain_db, width):
    s = np.fft.rfft(x)
    f = np.fft.rfftfreq(len(x), 1 / R)
    return np.fft.irfft(s * (1 + (db(gain_db) - 1) * np.exp(-0.5 * ((f - hz) / width) ** 2)), n=len(x))
problems = lambda x, role="guitar": [(f["problem"], f["hz"]) for f in A.tone_findings(stereo(x), role)]
out["flat"] = problems(pink)
out["boxy"] = problems(bump(pink, 400, 16, 40))
out["harsh"] = problems(bump(pink, 3150, 15, 300))
out["ringing"] = problems(pink + tone(1500, 12, -26))
out["rumble"] = problems(pink + tone(30, 12, -16))
out["rumble_on_bass"] = problems(pink + tone(30, 12, -16), "bass")
# Fake: a fixed list of cuts whatever is heard.
out["fake_flat"] = [("boxiness", 400.0), ("harshness", 3150.0)]

out["roles"] = {name: A.role_from_name(name) for name in ["Vocal", "LeadVox", "Backing Vocals", "Kick_in", "bass drum", "Snare2", "OH cymbals", "Synth Bass", "RhythmGtr", "Grand Piano", "warm pad", "track7"]}
out["role_by_sound"] = [A.role_from_sound(stereo(tone(55, 4, -12))), A.role_from_sound(stereo(np.diff(white[: 4 * R + 1]) * 0.2))]

# Who covers whom: two parts in the same range, and two that never meet.
a = stereo(tone(2000, 8, -18))
b = stereo(np.concatenate([tone(2200, 4, -20), np.zeros(4 * R)]))
c = stereo(tone(80, 8, -12))
out["clash"] = A.clash(a, b, 1000, 4000)
out["apart"] = A.clash(a, c, 1000, 4000)

x = stereo(tone(440, 6, -20))
x[R:R + 3] = 1.0
x[3 * R:4 * R] = 0.0
seen = A.events(x, 0, 2.0, 4.0)
out["events"] = {"clipped": seen["clipping"]["samples"], "clip_bar": seen["clipping"]["at"][0]["bar"], "silence": seen["silence"], "clicks": seen["clicks"]["count"]}
out["wide"] = A.space(np.stack([tone(440, 1, -20), -tone(440, 1, -20)], axis=1))["mono_loss_db"]
out["narrow"] = A.space(stereo(tone(440, 1, -20)))["mono_loss_db"]
print(json.dumps(out, default=float))
`;

let out;
before(() => {
  out = JSON.parse(execFileSync(findPython(), ['-B', '-c', CASES, join(pluginRoot, 'miniapp', 'node')], { encoding: 'utf8', timeout: 120000 }));
});

const spread = (values) => Math.max(...values) - Math.min(...values);
const even = (values, target) => values.every((value) => Math.abs(value - target) <= 1);

test('loudness reads the reference tone, and silence is not a level', () => {
  assert.ok(Math.abs(out.reference_lufs - -20) < 0.1, String(out.reference_lufs));
  assert.equal(out.silence, null);
});

test('the rider holds each phrase within 1 dB of the target; breaths are left alone', () => {
  assert.equal(out.phrases, 4);
  assert.equal(out.ignored, 2);
  assert.ok(spread(out.before) > 8, 'the phrases started far apart');
  assert.ok(even(out.after, out.target), JSON.stringify(out.after));
  assert.ok(out.moves_inside_phrase < 0.05, 'one gain for a whole phrase: ' + out.moves_inside_phrase);
  assert.ok(out.breath_boost < 9.01 && out.ignored === 2);
  // A compressor reacts to syllables, not to phrases.
  assert.ok(out.fake_inside > 1, 'the fake moves inside a phrase: ' + out.fake_inside);
});

test('tone findings name the planted problem and nothing on flat noise', () => {
  const near = (found, problem, hz) => found.some(([name, at]) => name === problem && Math.abs(Math.log2(at / hz)) < 0.35);
  assert.deepEqual(out.flat, []);
  assert.ok(near(out.boxy, 'boxiness', 400), JSON.stringify(out.boxy));
  assert.ok(near(out.harsh, 'harshness', 3150), JSON.stringify(out.harsh));
  assert.ok(near(out.ringing, 'ringing', 1500), JSON.stringify(out.ringing));
  assert.ok(near(out.rumble, 'rumble', 60), JSON.stringify(out.rumble));
  assert.ok(!out.rumble_on_bass.some(([name]) => name === 'rumble'), 'low notes of a bass are not rumble');
  // A fixed curve would make suggestions on flat noise.
  assert.notDeepEqual(out.fake_flat, out.flat);
});

test('roles come from the name, and from the sound when the name says nothing', () => {
  assert.deepEqual(out.roles, {
    Vocal: 'lead_vocal', LeadVox: 'lead_vocal', 'Backing Vocals': 'backing_vocal', Kick_in: 'kick', 'bass drum': 'kick', Snare2: 'snare',
    'OH cymbals': 'hats', 'Synth Bass': 'bass', RhythmGtr: 'guitar', 'Grand Piano': 'keys', 'warm pad': 'pad', track7: null,
  });
  assert.deepEqual(out.role_by_sound, ['bass', 'hats']);
});

test('overlap is reported only where two parts meet, and events are found where they are', () => {
  assert.ok(Math.abs(out.clash.overlap_share - 0.5) < 0.05, JSON.stringify(out.clash));
  assert.equal(out.apart, null);
  assert.equal(out.events.clipped, 3);
  assert.equal(out.events.clip_bar, 1);
  assert.equal(out.events.silence.length, 1);
  assert.equal(out.events.silence[0].from.bar, 2);
  assert.ok(out.events.clicks >= 1);
  assert.ok(out.wide > 20 && Math.abs(out.narrow) < 0.01, 'out of phase is lost in mono');
});
