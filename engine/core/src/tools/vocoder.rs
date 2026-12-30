//! `paw:vocoder`: the voice on the track shapes another sound, played from the
//! notes of the stage or taken from another track.
//!
//! The vocoder voice is a bank of band-pass filters with envelope followers (H.
//! Dudley, "Remaking speech", JASA 1939). The formant, talkbox and robot voices
//! use linear prediction: an all-pole filter fitted to each 5 ms of the voice
//! (J. Makhoul, "Linear prediction: a tutorial review", Proceedings of the IEEE,
//! 1975; the Levinson-Durbin recursion) run as a normalized lattice, which keeps
//! its energy while the coefficients move (A. H. Gray and J. D. Markel, "A
//! normalized digital filter structure", IEEE Trans. ASSP, 1975). Filters are the trapezoidal state
//! variable filter of A. Simper, two bands to a register. The oscillators are
//! band-limited by polynomial steps (Välimäki and Huovilainen, 2007).

use super::chorus::motion::{self, frac, hush, pulse, saw, soft, warp, Switch};
use super::drive::over::{Four, Lane, F2};
use crate::data::{Note, StageData};
use crate::math::{exp2_fast, flush, sqrt};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE};

const VOICE: usize = 0;
const CLARITY: usize = 1;
const CARRIER: usize = 2;
const NOTE: usize = 3;
const CHORD: usize = 4;
const BANDS: usize = 5;
const FORMANT: usize = 6;
const BREATH: usize = 7;
const SIBILANCE: usize = 8;
const RELEASE: usize = 9;
const GLIDE: usize = 10;
const SPREAD: usize = 11;
const VOICING: usize = 12;

const VOCODER: usize = 0;
const TALKBOX: usize = 2;
const ROBOT: usize = 3;
const VOICES: &[&str] = &["vocoder", "formant", "talkbox", "robot"];
const CARRIERS: &[&str] = &["notes", "key"];
const CHORDS: &[&str] = &["one", "fifth", "octave", "minor", "major"];
const INTERVALS: [&[f64]; 5] = [&[0.0], &[0.0, 7.0], &[0.0, 12.0], &[0.0, 3.0, 7.0], &[0.0, 4.0, 7.0]];

const CONTROLS: &[Control] = &[
    Control::choice("voice", "Voice", VOICES, VOCODER, "Vocoder is the band machine, formant a smooth sung vowel, talkbox a mouth on a buzzing amp, robot a spoken machine."),
    Control::linear("clarity_pct", "Clarity", "%", 0.0, 100.0, 60.0, 1.0, "How easy the words are to follow: consonants, speed and air move together."),
    Control::choice("carrier", "Plays through", CARRIERS, 0, "Notes: the built-in synth plays the stage's notes. Key: another track is shaped by the voice.").fixed(),
    Control::linear("note", "Pitch without notes", "", 24.0, 96.0, 45.0, 1.0, "MIDI note the synth holds when the stage has no notes; 69 is A4.").fixed(),
    Control::choice("chord", "Chord without notes", CHORDS, 1, "Which chord it holds on that pitch.").fixed(),
    Control::linear("bands", "Detail", "bands", 12.0, 40.0, 28.0, 1.0, "More bands make words clearer; fewer sound older.").fixed(),
    Control::linear("formant_st", "Formant", "st", -12.0, 12.0, 0.0, 0.1, "Moves the mouth shapes up for a smaller voice, down for a bigger one."),
    Control::linear("breath_pct", "Breath", "%", 0.0, 100.0, 5.0, 1.0, "Noise mixed into the synth."),
    Control::linear("sibilance_pct", "Consonants", "%", 0.0, 200.0, 100.0, 1.0, "How much of the voice's own s, t and f comes through."),
    Control::log("release_ms", "Release", "ms", 5.0, 500.0, 15.0, 1.0, "Vocoder voice: how fast the shape follows the voice falling away."),
    Control::linear("glide_ms", "Glide", "ms", 0.0, 500.0, 0.0, 1.0, "Slides from the note before."),
    Control::linear("spread_pct", "Spread", "%", 0.0, 100.0, 50.0, 1.0, "Stereo width of the synth."),
    Control::linear("voicing_pct", "Unvoiced", "%", 0.0, 100.0, 50.0, 1.0, "How readily a sound is taken as a hiss and not a tone."),
];

const MOST_BANDS: usize = 40;
const GROUPS: usize = MOST_BANDS / 4;
const MOST_NOTES: usize = 8;
const ORDER: usize = 48;
const WINDOW: usize = 1440;
const HOP: i64 = 240;
/// Past samples kept for the analysis, room for a formant move of an octave down.
const PAST: usize = 4096;
/// A note's rise and fall in samples.
const RISE: f64 = 240.0;
const FALL: i64 = 1440;
const PRE: f64 = 0.95;
const QUIET: usize = 96_000;

/// Four band-pass filters side by side in single precision, each with its own
/// tuning; the states are kept apart, so one tuning serves both channels.
#[derive(Clone, Copy)]
struct Tuning {
    a1: Four,
    a2: Four,
    a3: Four,
    k: Four,
}

#[derive(Clone, Copy)]
struct State([Four; 4]);

#[inline(always)]
fn four(v: [f64; 4]) -> Four {
    Four::narrow(F2::new(v[0], v[1]), F2::new(v[2], v[3]))
}

#[inline(always)]
fn sum(v: Four) -> f64 {
    let (a, b) = v.widen();
    (a.a() + a.b()) + (b.a() + b.b())
}

#[inline(always)]
fn absolute(v: Four) -> Four {
    Four::below_zero(v, Four::splat(0.0).sub(v), v)
}

/// Values far below audibility become exact zero.
#[inline(always)]
fn settle(v: Four) -> Four {
    Four::below_zero(absolute(v).sub(Four::splat(1e-15)), Four::splat(0.0), v)
}

impl Tuning {
    fn none() -> Tuning {
        let zero = Four::splat(0.0);
        Tuning { a1: zero, a2: zero, a3: zero, k: zero }
    }
    /// A band with no frequency gives no sound.
    fn new(hz: [Option<f64>; 4], q: f64) -> Tuning {
        let k = 1.0 / q;
        let mut c = [[0.0; 4]; 4];
        for (i, hz) in hz.iter().enumerate() {
            if let Some(hz) = hz {
                let g = warp(hz.min(0.45 * RATE), RATE);
                let a1 = 1.0 / (1.0 + g * (g + k));
                (c[0][i], c[1][i], c[2][i], c[3][i]) = (a1, g * a1, g * g * a1, k);
            }
        }
        Tuning { a1: four(c[0]), a2: four(c[1]), a3: four(c[2]), k: four(c[3]) }
    }
}

impl State {
    fn empty() -> State {
        State([Four::splat(0.0); 4])
    }
    /// Two second-order stages, each with a peak of one.
    #[inline(always)]
    fn tick(&mut self, t: &Tuning, x: Four) -> Four {
        let mut v = x;
        for pair in self.0.chunks_exact_mut(2) {
            let v3 = v.sub(pair[1]);
            let v1 = t.a1.mul(pair[0]).add(t.a2.mul(v3));
            let v2 = pair[1].add(t.a2.mul(pair[0])).add(t.a3.mul(v3));
            pair[0] = v1.add(v1).sub(pair[0]);
            pair[1] = v2.add(v2).sub(pair[1]);
            v = v1.mul(t.k);
        }
        v
    }
    fn flush(&mut self) {
        self.0 = self.0.map(settle);
    }
}

/// A sounding note.
#[derive(Clone, Copy, Default)]
struct Sung {
    start: i64,
    end: i64,
    hz: f64,
    from: f64,
    amp: f64,
}

fn hertz(pitch: f64) -> f64 {
    440.0 * exp2_fast((pitch - 69.0) / 12.0)
}

struct Vocoder {
    notes: Vec<Note>,
    /// The latest end among the notes up to each one.
    reach: Vec<i64>,
    sung: [Sung; MOST_NOTES],
    singing: usize,
    /// The bands four at a time: the voice's and the synth's tunings, their
    /// states, and the level followed for each.
    hear: [Tuning; GROUPS],
    shape: [Tuning; GROUPS],
    analysis: [State; GROUPS],
    synthesis: [[State; 2]; GROUPS],
    heard: [Four; GROUPS],
    carried: [Four; GROUPS],
    /// The band count and formant move the filters are tuned for.
    tuned: (usize, f64),
    past: Vec<f32>,
    at: usize,
    before: f64,
    window: Vec<f64>,
    /// Lattice coefficients, their partners `sqrt(1 - k*k)` and the gain, moving
    /// towards the latest analysis.
    k: [f64; ORDER],
    c: [f64; ORDER],
    k_step: [f64; ORDER],
    gain: f64,
    gain_step: f64,
    order: usize,
    lattice: [F2; ORDER + 1],
    out_before: F2,
    car_before: F2,
    car_power: f64,
    /// Voice energy above 4 kHz and in all, the split's state and the result.
    high: f64,
    all: f64,
    split: f64,
    hiss: f64,
    unvoiced: f64,
    quiet: usize,
    switch: Switch,
    /// The voice sounding, `None` until first heard.
    voice_now: Option<usize>,
}

impl Vocoder {
    fn retune(&mut self, bands: usize, formant: f64) {
        let spacing = exp2_fast(crate::math::log2_fast(100.0) / (bands - 1) as f64);
        let q = 0.64 * sqrt(spacing) / (spacing - 1.0);
        let centre = |i: usize| 100.0 * exp2_fast(i as f64 * crate::math::log2_fast(spacing));
        let moved = exp2_fast(formant / 12.0);
        for g in 0..GROUPS {
            let band = |j: usize| (4 * g + j < bands).then(|| centre(4 * g + j));
            self.hear[g] = Tuning::new([band(0), band(1), band(2), band(3)], q);
            self.shape[g] = Tuning::new([band(0), band(1), band(2), band(3)].map(|hz| hz.map(|hz| hz * moved)), q);
        }
        self.tuned = (bands, formant);
    }

    /// The notes heard in the cell that starts at `t`.
    fn gather(&mut self, t: i64, p: &Params, voice: usize) {
        self.singing = 0;
        let robot = voice == ROBOT;
        if self.notes.is_empty() {
            let root = p.get(NOTE);
            let chord = INTERVALS[(p.get(CHORD) as usize).min(CHORDS.len() - 1)];
            for &interval in chord.iter().take(if robot { 1 } else { chord.len() }) {
                let hz = hertz(root + interval);
                self.sung[self.singing] = Sung { start: 0, end: i64::MAX / 2, hz, from: hz, amp: 1.0 };
                self.singing += 1;
            }
            return;
        }
        let mut i = self.notes.partition_point(|n| n.start < t + CHUNK as i64);
        while i > 0 && self.singing < MOST_NOTES {
            i -= 1;
            if self.reach[i] + FALL <= t {
                break;
            }
            let n = self.notes[i];
            if n.end + FALL <= t {
                continue;
            }
            let from = if i > 0 && p.get(GLIDE) > 0.0 { hertz(self.notes[i - 1].pitch) } else { hertz(n.pitch) };
            self.sung[self.singing] = Sung { start: n.start, end: n.end, hz: hertz(n.pitch), from, amp: 0.3 + 0.7 * n.velocity / 127.0 };
            self.singing += 1;
            // The robot says one thing at a time: the latest note.
            if robot {
                break;
            }
        }
    }

    /// The built-in synth at song position `at`.
    #[inline]
    fn synth(&self, at: i64, voice: usize, glide: f64, spread: f64) -> [f64; 2] {
        let mut out = [0.0; 2];
        let mut loud = 0.0;
        for s in &self.sung[..self.singing] {
            let n = at - s.start;
            if n < 0 || at >= s.end.saturating_add(FALL) {
                continue;
            }
            let fall = if at < s.end { 1.0 } else { 1.0 - (at - s.end) as f64 / FALL as f64 };
            let env = (n as f64 / RISE).min(1.0) * fall * s.amp;
            // A slide from the note before, and its phase in closed form.
            let (mut hz, mut cycles) = (s.hz, s.hz * n as f64);
            if glide > 0.0 && s.from != s.hz {
                let tau = glide / 3.0;
                let left = exp2_fast(-(n as f64) / tau * core::f64::consts::LOG2_E);
                hz += (s.from - s.hz) * left;
                cycles += (s.from - s.hz) * tau * (1.0 - left);
            }
            let phase = cycles / RATE;
            let dt = hz / RATE;
            let [a, b] = match voice {
                ROBOT => [pulse(frac(phase), dt, 0.08) + 0.84; 2],
                TALKBOX => {
                    let t = frac(phase);
                    [0.6 * saw(t, dt) + 0.4 * (pulse(t, dt, 0.3) + 0.4); 2]
                }
                _ => [saw(frac(phase * 1.0017), dt * 1.0017), saw(frac(phase * 0.9983 + 0.37), dt * 0.9983)],
            };
            let w = 0.5 + 0.5 * spread;
            out[0] += env * (w * a + (1.0 - w) * b);
            out[1] += env * (w * b + (1.0 - w) * a);
            loud += env * env;
        }
        let scale = 0.35 / sqrt(loud.max(1.0));
        [out[0] * scale, out[1] * scale]
    }

    /// Fits the all-pole filter to the last 30 ms of the voice.
    fn analyse(&mut self, formant: f64) {
        let order = self.order;
        let step = exp2_fast(formant / 12.0);
        let mut x = [0.0f64; WINDOW];
        for (i, v) in x.iter_mut().enumerate() {
            let back = (WINDOW - 1 - i) as f64 * step;
            let whole = back as usize;
            let part = back - whole as f64;
            let read = |b: usize| self.past[(self.at + PAST - 1 - b) % PAST] as f64;
            *v = (read(whole) + part * (read(whole + 1) - read(whole))) * self.window[i];
        }
        let mut r = [0.0f64; ORDER + 1];
        for (lag, r) in r.iter_mut().enumerate().take(order + 1) {
            let mut sums = [0.0; 4];
            for (a, b) in x[lag..].chunks_exact(4).zip(x[..WINDOW - lag].chunks_exact(4)) {
                for j in 0..4 {
                    sums[j] += a[j] * b[j];
                }
            }
            *r = (sums[0] + sums[1]) + (sums[2] + sums[3]);
        }
        let mut target = [0.0; ORDER];
        let heard = r[0];
        if r[0] > 1e-9 {
            r[0] *= 1.0001;
            for (lag, r) in r.iter_mut().enumerate().take(order + 1).skip(1) {
                // Widens the peaks by 60 Hz, so no formant whistles.
                let w = 2.0 * core::f64::consts::PI * 60.0 * lag as f64 / RATE;
                *r *= exp2_fast(-0.5 * w * w * core::f64::consts::LOG2_E);
            }
            let mut a = [0.0f64; ORDER + 1];
            a[0] = 1.0;
            let mut error = r[0];
            for i in 1..=order {
                let mut sum = 0.0;
                for j in 0..i {
                    sum += a[j] * r[i - j];
                }
                let k = (-sum / error).clamp(-0.999, 0.999);
                for j in 1..=i / 2 {
                    let (low, high) = (a[j], a[i - j]);
                    a[j] = low + k * high;
                    if j != i - j {
                        a[i - j] = high + k * low;
                    }
                }
                a[i] = k;
                target[i - 1] = k;
                error *= 1.0 - k * k;
            }
        }
        let cells = HOP as f64 / CHUNK as f64;
        for (i, &t) in target.iter().enumerate() {
            self.k_step[i] = (t - self.k[i]) / cells;
        }
        // The lattice keeps the level of what it is given, so it is given the
        // voice's. A Hamming window's energy is about 0.397 of its length.
        self.gain_step = (sqrt(heard / (0.397 * WINDOW as f64)) - self.gain) / cells;
    }
}

impl Tool for Vocoder {
    fn reset(&mut self) {
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover) {
            return;
        }
        self.analysis = [State::empty(); GROUPS];
        self.synthesis = [[State::empty(); 2]; GROUPS];
        self.heard = [Four::splat(0.0); GROUPS];
        self.carried = [Four::splat(0.0); GROUPS];
        self.past.fill(0.0);
        self.at = 0;
        self.before = 0.0;
        self.k = [0.0; ORDER];
        self.k_step = [0.0; ORDER];
        self.c = [1.0; ORDER];
        self.gain = 0.0;
        self.gain_step = 0.0;
        self.lattice = [F2::splat(0.0); ORDER + 1];
        self.out_before = F2::splat(0.0);
        self.car_before = F2::splat(0.0);
        self.car_power = 0.0;
        (self.high, self.all, self.split, self.hiss, self.unvoiced) = (0.0, 0.0, 0.0, 0.0, 0.0);
        self.singing = 0;
        self.quiet = QUIET + 1;
        self.switch.reset();
        self.voice_now = None;
    }
    fn settled(&self) -> bool {
        self.quiet > QUIET
    }
    fn load(&mut self, data: &StageData) {
        self.notes = data.notes.clone();
        let mut end = i64::MIN;
        self.reach = self.notes.iter().map(|n| {
            end = end.max(n.end);
            end
        }).collect();
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let p = io.params;
        let wanted = (p.get(VOICE) as usize).min(VOICES.len() - 1);
        let bands = (p.get(BANDS) as usize).clamp(12, MOST_BANDS);
        if self.tuned != (bands, p.get(FORMANT)) {
            self.retune(bands, p.get(FORMANT));
        }
        let keyed = p.get(CARRIER) > 0.5;
        let cell = io.frame - io.frame.rem_euclid(CHUNK as i64);
        if !keyed {
            self.gather(cell, p, self.voice_now.unwrap_or(wanted));
        }
        let glide = p.get(GLIDE) * 1e-3 * RATE;
        let clarity = p.get(CLARITY) * 0.01;
        let release = p.get(RELEASE) * exp2_fast(1.0 - 2.0 * clarity);
        let coef = |ms: f64| 1.0 - exp2_fast(-core::f64::consts::LOG2_E / (ms * 1e-3 * RATE));
        let (attack, release) = (Four::splat(coef(2.0) as f32), Four::splat(coef(release) as f32));
        let (car_up, car_down) = (Four::splat(coef(2.0) as f32), Four::splat(coef(100.0) as f32));
        let groups = bands.div_ceil(4);
        let split = 1.0 - exp2_fast(-core::f64::consts::LOG2_E * 2.0 * core::f64::consts::PI * 4000.0 / RATE);
        let smooth = coef(5.0);
        let threshold = 0.7 - 0.006 * p.get(VOICING);
        let key = if keyed { io.key().map(|(l, r)| {
            let mut both = [[0.0f32; CHUNK]; 2];
            both[0][..n].copy_from_slice(l);
            both[1][..n].copy_from_slice(r);
            both
        }) } else { None };
        let mut meter = 0.0;
        for i in 0..n {
            let at = io.frame + i as i64;
            let (voice, faded, changed) = self.switch.tick(wanted);
            self.voice_now = Some(voice);
            if changed {
                // Stays silent while the new voice's filters and levels settle.
                self.switch.hold(1440);
                self.car_power = 0.0;
                self.out_before = F2::splat(0.0);
            }
            let order = if voice == TALKBOX { bands * 4 / 5 } else { bands * 3 / 2 }.clamp(12, ORDER);
            if changed || order != self.order {
                self.order = order;
                self.k = [0.0; ORDER];
                self.c = [1.0; ORDER];
                self.k_step = [0.0; ORDER];
                self.lattice = [F2::splat(0.0); ORDER + 1];
            }
            let x = [io.left[i], io.right[i]];
            self.quiet = if x == [0.0; 2] { self.quiet.saturating_add(1) } else { 0 };
            let mono = hush(0.5 * (x[0] as f64 + x[1] as f64));
            let mono = if mono.is_finite() { mono.clamp(-8.0, 8.0) } else { 0.0 };

            // Is this a hiss or a tone?
            self.split = flush(self.split + split * (mono - self.split));
            let above = mono - self.split;
            self.high = flush(self.high + smooth * (above * above - self.high));
            self.all = flush(self.all + smooth * (mono * mono - self.all));
            let hissing = if self.all > 1e-8 && self.high > threshold * self.all { 1.0 } else { 0.0 };
            self.unvoiced = flush(self.unvoiced + smooth * (hissing - self.unvoiced));
            let u = self.unvoiced;

            let mut car = match &key {
                Some(k) => [k[0][i] as f64, k[1][i] as f64].map(|v| if v.is_finite() { v.clamp(-8.0, 8.0) } else { 0.0 }),
                None if keyed => [0.0; 2],
                None => self.synth(at, voice, glide, io.ramp(SPREAD, i) * 0.01),
            };
            // Breath and unvoiced sounds are noise; a silent synth stays silent.
            let sounding = if car == [0.0; 2] { 0.0 } else { 1.0 };
            let breath = (io.ramp(BREATH, i) * 0.01).max(u);
            for (c, v) in car.iter_mut().enumerate() {
                *v += breath * (sounding * 0.35 * motion::noise(91 + c as u64, at) - *v);
            }
            let car = F2::new(car[0], car[1]);

            // The analysis takes the voice with its highs raised.
            self.past[self.at] = (mono - PRE * self.before) as f32;
            self.at = (self.at + 1) % PAST;

            let mut y;
            if voice == VOCODER {
                let voiced = Four::splat(mono as f32);
                let (l, r) = (Four::splat(car.a() as f32), Four::splat(car.b() as f32));
                let zero = Four::splat(0.0);
                let (mut left, mut right) = (zero, zero);
                for g in 0..groups {
                    let level = absolute(self.analysis[g].tick(&self.hear[g], voiced));
                    let step = level.sub(self.heard[g]);
                    self.heard[g] = self.heard[g].add(Four::below_zero(step, release, attack).mul(step));
                    let a = self.synthesis[g][0].tick(&self.shape[g], l);
                    let b = self.synthesis[g][1].tick(&self.shape[g], r);
                    let size = absolute(a).add(absolute(b)).mul(Four::splat(0.5));
                    let step = size.sub(self.carried[g]);
                    self.carried[g] = self.carried[g].add(Four::below_zero(step, car_down, car_up).mul(step));
                    // Levels each band of the synth, then gives it the voice's.
                    let want = self.heard[g];
                    let gain = want.div(self.carried[g].add(Four::splat(1e-4)));
                    let gain = Four::below_zero(Four::splat(40.0).sub(gain), Four::splat(40.0), gain);
                    let gain = Four::below_zero(want.sub(Four::splat(1e-7)), zero, gain);
                    left = left.add(a.mul(gain));
                    right = right.add(b.mul(gain));
                }
                y = F2::new(1.3 * sum(left), 1.3 * sum(right));
            } else {
                if at.rem_euclid(HOP) == 0 {
                    self.analyse(io.ramp(FORMANT, i));
                }
                if at.rem_euclid(CHUNK as i64) == 0 {
                    for ((k, c), step) in self.k.iter_mut().zip(self.c.iter_mut()).zip(self.k_step) {
                        *k = (*k + step).clamp(-0.999, 0.999);
                        *c = sqrt(1.0 - *k * *k);
                    }
                    self.gain = (self.gain + self.gain_step).max(0.0);
                }
                // The synth is raised the same way and set to unit level.
                let raised = car - self.car_before * F2::splat(PRE);
                self.car_before = car;
                let power = 0.5 * (raised.a() * raised.a() + raised.b() * raised.b());
                self.car_power = flush(self.car_power + 0.002 * (power - self.car_power));
                let level = if self.car_power > 1e-12 { self.gain / sqrt(self.car_power + 1e-7) } else { 0.0 };
                let mut f = raised * F2::splat(level);
                for m in (0..self.order).rev() {
                    let (k, c) = (F2::splat(self.k[m]), F2::splat(self.c[m]));
                    let on = c * f - k * self.lattice[m];
                    self.lattice[m + 1] = (k * f + c * self.lattice[m]).flush();
                    f = on;
                }
                self.lattice[0] = f.flush();
                self.out_before = (f + self.out_before * F2::splat(PRE)).flush();
                y = self.out_before;
                if voice == TALKBOX {
                    y = F2::new(soft(1.5 * y.a()) / 1.5, soft(1.5 * y.b()) / 1.5);
                }
            }
            self.before = mono;

            // The voice's own consonants, mostly while it hisses.
            self.hiss = flush(self.hiss + 0.48 * (mono - self.hiss));
            let own = (mono - self.hiss) * io.ramp(SIBILANCE, i) * 0.01 * (0.4 + io.ramp(CLARITY, i) * 0.01) * (0.25 + 0.75 * u);
            let y = [y.a() + own, y.b() + own];
            io.left[i] = hush(y[0] * faded) as f32;
            io.right[i] = hush(y[1] * faded) as f32;
            if self.quiet > QUIET / 2 {
                self.lattice = [F2::splat(0.0); ORDER + 1];
                self.out_before = F2::splat(0.0);
                io.left[i] = 0.0;
                io.right[i] = 0.0;
            }
            meter = u;
        }
        for g in 0..groups {
            self.analysis[g].flush();
            self.synthesis[g].iter_mut().for_each(State::flush);
            self.heard[g] = settle(self.heard[g]);
            self.carried[g] = settle(self.carried[g]);
        }
        io.meters[0] = meter as f32;
        io.meters[1] = if keyed { 0.0 } else { self.singing as f32 };
        #[cfg(test)]
        super::reverb::space::planted::spoil(io);
    }
}

fn make(_params: &Params) -> Box<dyn Tool> {
    let tau = 2.0 * core::f64::consts::PI / (WINDOW - 1) as f64;
    Box::new(Vocoder {
        notes: Vec::new(),
        reach: Vec::new(),
        sung: [Sung::default(); MOST_NOTES],
        singing: 0,
        hear: [Tuning::none(); GROUPS],
        shape: [Tuning::none(); GROUPS],
        analysis: [State::empty(); GROUPS],
        synthesis: [[State::empty(); 2]; GROUPS],
        heard: [Four::splat(0.0); GROUPS],
        carried: [Four::splat(0.0); GROUPS],
        tuned: (0, 0.0),
        past: vec![0.0; PAST],
        at: 0,
        before: 0.0,
        window: (0..WINDOW).map(|i| 0.54 - 0.46 * crate::math::cos(tau * i as f64)).collect(),
        k: [0.0; ORDER],
        k_step: [0.0; ORDER],
        c: [1.0; ORDER],
        gain: 0.0,
        gain_step: 0.0,
        order: 0,
        lattice: [F2::splat(0.0); ORDER + 1],
        out_before: F2::splat(0.0),
        car_before: F2::splat(0.0),
        car_power: 0.0,
        high: 0.0,
        all: 0.0,
        split: 0.0,
        hiss: 0.0,
        unvoiced: 0.0,
        quiet: QUIET + 1,
        switch: Switch::default(),
        voice_now: None,
    })
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:vocoder",
    version: 1,
    label: "Robot, vocoder and talkbox",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: &["unvoiced", "notes"],
    auto: Auto::LEVEL,
    make,
}];

#[cfg(test)]
mod tests {
    use super::super::chorus::motion::{noise as hash_noise, rules::{self, Rules}};
    use super::*;
    use crate::testkit::*;

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        for (k, voice) in VOICES.iter().enumerate() {
            let base = format!(r#"{{"voice":"{voice}"}}"#);
            let busy = format!(r#"{{"voice":"{voice}","clarity_pct":90,"formant_st":4,"breath_pct":20,"spread_pct":80}}"#);
            rules::every(Rules {
                def: &DEFS[0],
                neutral: None,
                busy: &busy,
                short: &base,
                tail: 60_000,
                sweeps: &[("breath_pct", 0.0, 100.0, &base), ("sibilance_pct", 0.0, 200.0, &base), ("spread_pct", 0.0, 100.0, &base), ("voicing_pct", 0.0, 100.0, &base), ("clarity_pct", 0.0, 100.0, &base)],
                slow_sweeps: &[("formant_st", -12.0, 12.0, &base), ("voice", k as f64, ((k + 1) % 4) as f64, &base)],
                stepped: (SPREAD, "spread_pct", 0.0, 100.0, &base),
            });
            rules::pieces(&DEFS[0], &[("voice", k as f64), ("formant_st", 3.0), ("chord", 3.0)]);
        }
    }

    /// Speech-like material: a buzz through two moving resonances, in
    /// syllables, or a hiss.
    fn talk(n: usize) -> Stereo {
        let mut low = [0.0f64; 2];
        let mut high = [0.0f64; 2];
        let samples: Vec<f32> = (0..n)
            .map(|i| {
                let t = i as f64 / RATE;
                let buzz = 2.0 * frac(120.0 * t) - 1.0;
                let ring = |s: &mut [f64; 2], hz: f64| {
                    let (r, w) = (0.985, 2.0 * core::f64::consts::PI * hz / RATE);
                    let y = buzz + 2.0 * r * w.cos() * s[0] - r * r * s[1];
                    *s = [y, s[0]];
                    y * (1.0 - r)
                };
                let v = ring(&mut low, 500.0) + 0.7 * ring(&mut high, 1500.0);
                let syllable = (core::f64::consts::PI * frac(3.0 * t)).sin().powi(2);
                (0.1 * v * syllable) as f32
            })
            .collect();
        [samples.clone(), samples]
    }

    fn sung(kind: &str, params: &str, notes: &str, x: &Stereo) -> Vec<f32> {
        let extra = if notes.is_empty() { r#""auto_level":false"#.to_string() } else { format!(r#""auto_level":false,"notes":{notes}"#) };
        render(&one_tool(kind, params, &extra, false), &[("T", x)], x[0].len(), Options::default()).unwrap().post("T")[0].clone()
    }

    /// The share of the power in `y` at whole multiples of `hz`.
    fn on_pitch(y: &[f32], hz: f64) -> f64 {
        let total: f64 = y.iter().map(|&v| (v as f64).powi(2)).sum();
        let mut found = 0.0;
        for k in 1..=(6000.0 / hz) as usize {
            let w = 2.0 * core::f64::consts::PI * hz * k as f64 / RATE;
            // Short stretches, so a slow detune or envelope does not count against it.
            for part in y.chunks_exact(2400) {
                let (mut s, mut c) = (0.0, 0.0);
                for (i, &v) in part.iter().enumerate() {
                    let window = 0.5 - 0.5 * (2.0 * core::f64::consts::PI * i as f64 / 2400.0).cos();
                    s += v as f64 * window * (w * i as f64).sin();
                    c += v as f64 * window * (w * i as f64).cos();
                }
                // The power of a steady tone at this frequency, under a Hann window.
                found += (s * s + c * c) * 8.0 / 2400.0;
            }
        }
        found / total
    }

    #[test]
    fn it_follows_the_notes_and_a_ring_modulator_does_not() {
        let x = talk(96_000);
        // A3 for a second, then F4.
        let notes = "[[0,2,57,100],[2,2,65,100]]";
        for voice in VOICES {
            let y = sung("paw:vocoder", &format!(r#"{{"voice":"{voice}","sibilance_pct":0}}"#), notes, &x);
            let (first, second) = (&y[9600..45_600], &y[57_600..93_600]);
            for (part, right, wrong) in [(first, 220.0, 349.23), (second, 349.23, 220.0)] {
                let (a, b) = (on_pitch(part, right), on_pitch(part, wrong));
                assert!(a > 0.6 && b < 0.5 * a, "{voice}: {a} on the note, {b} on the other");
            }
        }
        let fake = sung("paw:ringmod", r#"{"mode":"ring","freq_hz":220,"depth_pct":100}"#, "", &x);
        assert!(!(on_pitch(&fake[57_600..93_600], 349.23) > 0.6));
    }

    /// Level in 10 ms steps.
    fn outline(y: &[f32]) -> Vec<f64> {
        y.chunks_exact(480).map(|w| (w.iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / 480.0).sqrt()).collect()
    }

    fn alike(a: &[f64], b: &[f64]) -> f64 {
        let mean = |v: &[f64]| v.iter().sum::<f64>() / v.len() as f64;
        let (ma, mb) = (mean(a), mean(b));
        let top: f64 = a.iter().zip(b).map(|(x, y)| (x - ma) * (y - mb)).sum();
        let norm = |v: &[f64], m: f64| v.iter().map(|x| (x - m).powi(2)).sum::<f64>().sqrt();
        top / (norm(a, ma) * norm(b, mb))
    }

    /// The likeness at the best lag up to 20 ms: filters answer a little late.
    fn follows(said: &[f64], y: &[f64]) -> f64 {
        (0..=2).map(|lag| alike(&said[..said.len() - lag], &y[lag..])).fold(-1.0, f64::max)
    }

    #[test]
    fn the_syllables_come_through() {
        let x = talk(96_000);
        let said = outline(&x[0]);
        let scores = |voice: &str, release: f64| {
            let y = outline(&sung("paw:vocoder", &format!(r#"{{"voice":"{voice}","sibilance_pct":0,"release_ms":{release}}}"#), "", &x));
            (alike(&said, &y), follows(&said, &y))
        };
        // Two bounds: 0.85 with no lag and 0.93 at the best lag up to 20 ms.
        // The voices score 0.875 to 0.894 and 0.945 to 0.961.
        for voice in VOICES {
            let (at_once, late) = scores(voice, 15.0);
            assert!(at_once > 0.85 && late > 0.93, "{voice}: {at_once} {late}");
        }
        // The fake: a shape that falls four times too slowly fails both.
        let (at_once, late) = scores("vocoder", 60.0);
        assert!(at_once < 0.85 && late < 0.93, "slow: {at_once} {late}");
        // The plain synth holds its level, so the measure can fail.
        let synth = sung("paw:ringmod", r#"{"depth_pct":0}"#, "", &sine(96_000, 110.0, -12.0));
        assert!(follows(&said, &outline(&synth)) < 0.3);
    }

    /// The share of the power above 4 kHz, by a second-order split.
    fn bright(y: &[f32]) -> f64 {
        let tuning = Tuning::new([Some(8000.0); 4], 1.0);
        let mut s = State::empty();
        let (mut high, mut all) = (0.0, 0.0);
        for &v in y {
            let b = sum(s.tick(&tuning, Four::splat(v))) / 4.0;
            high += b * b;
            all += (v as f64).powi(2);
        }
        high / all
    }

    #[test]
    fn hisses_stay_clear() {
        // White noise with its lows taken out, as in a long "s".
        let mut last = 0.0;
        let hiss: Vec<f32> = (0..48_000i64)
            .map(|i| {
                let v = hash_noise(5, i);
                let d = v - last;
                last = v;
                (0.15 * d) as f32
            })
            .collect();
        let x = [hiss.clone(), hiss];
        for voice in VOICES {
            let y = sung("paw:vocoder", &format!(r#"{{"voice":"{voice}"}}"#), "", &x);
            assert!(bright(&y[9600..]) > 0.5 * bright(&x[0][9600..]), "{voice} {} {}", bright(&y[9600..]), bright(&x[0][9600..]));
            // With no consonants and no reading it as unvoiced, the buzz takes over.
            let dull = sung("paw:vocoder", &format!(r#"{{"voice":"{voice}","voicing_pct":0,"sibilance_pct":0}}"#), "", &talk(48_000));
            assert!(bright(&dull[9600..]) < 0.25 * bright(&x[0][9600..]), "{voice} {}", bright(&dull[9600..]));
        }
    }

    #[test]
    fn another_track_can_be_the_synth() {
        let x = talk(48_000);
        let key = sine(48_000, 700.0, -12.0);
        for voice in VOICES {
            let song = one_tool("paw:vocoder", &format!(r#"{{"voice":"{voice}","carrier":"key","sibilance_pct":0,"breath_pct":0}}"#), r#""auto_level":false"#, true);
            let run = render(&song, &[("T", &x), ("K", &key)], 48_000, Options::default()).unwrap();
            let y = &run.post("T")[0][9600..];
            assert!(on_pitch(y, 700.0) > 0.6 && on_pitch(y, 450.0) < 0.2, "{voice} {} {}", on_pitch(y, 700.0), on_pitch(y, 450.0));
        }
    }

    #[test]
    fn a_jump_into_a_note_matches_the_straight_run() {
        let x = talk(96_000);
        let song = one_tool("paw:vocoder", r#"{"glide_ms":100}"#, r#""auto_level":false,"notes":[[0,1,50,90],[1,5,62,110]]"#, false);
        let run = |start: usize| render(&song, &[("T", &x)], 24_000, Options { start, ..Options::default() }).unwrap().post("T")[0].clone();
        // Filters start empty after a jump; after half a second they agree.
        let (whole, jumped) = (render(&song, &[("T", &x)], 96_000, Options::default()).unwrap(), run(48_000));
        let worst = whole.post("T")[0][72_000 - 4800..72_000].iter().zip(&jumped[24_000 - 4800..]).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
        assert!(worst < 2e-3, "{worst}");
    }
}
