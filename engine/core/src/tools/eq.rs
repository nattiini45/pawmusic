//! `paw:eq`: up to 24 bands, each still or moving with level, minimum or linear
//! phase. `eq_design.rs` makes the curves, `eq_linear.rs` the linear-phase
//! filter, `eq_curve.rs` the curve a picture or an agent reads.
//!
//! A moving band uses the soft-knee gain computer and the attack and release
//! smoothing of Giannoulis, Massberg and Reiss, "Digital Dynamic Range
//! Compressor Design" (2012), on the level of the band's own range. Its gain
//! steps every 16 samples of the song and is interpolated between designs half
//! a dB apart. The level correction is the core's (`auto_level`), measured on
//! what goes in and what comes out, so it follows the material while bands move.

use crate::math::{db_fast, db_to_lin, tan, time_coef, PI};
use crate::tool::{Auto, Control, Def, Group, Io, Params, Status, Tool, CHUNK, RATE};

#[path = "eq_curve.rs"]
pub mod curve;
#[path = "eq_design.rs"]
pub mod design;
#[path = "eq_linear.rs"]
pub mod linear;
#[path = "eq_pair.rs"]
pub mod pair;

use design::{proportional_q, sections, Analog, Band, Designer, Section, Shape, LIMIT_DB, SECTIONS, SHAPES, TAPS};
use linear::{delay_of, Linear};
use pair::Pair;

pub const AMOUNT: usize = 0;
pub const PHASE: usize = 1;
pub const RESOLUTION: usize = 2;

pub const ON: usize = 0;
pub const SOLO: usize = 1;
pub const TYPE: usize = 2;
pub const HZ: usize = 3;
pub const DB: usize = 4;
pub const Q: usize = 5;
pub const SLOPE: usize = 6;
pub const CUT: usize = 7;
pub const CHANNEL: usize = 8;
pub const MOVES: usize = 9;
pub const THRESHOLD: usize = 10;
pub const RANGE: usize = 11;
pub const RATIO: usize = 12;
pub const ATTACK: usize = 13;
pub const RELEASE: usize = 14;
pub const KNEE: usize = 15;
pub const DIRECTION: usize = 16;
pub const DETECT: usize = 17;
pub const KEY_BAND: usize = 18;
pub const WIDTH: usize = 19;

pub const BANDS: usize = 24;

const CONTROLS: &[Control] = &[
    Control::linear("amount_pct", "Amount", "%", 0.0, 200.0, 100.0, 1.0, "Scales every band's gain and moving range; notches and passes stay as set."),
    Control::choice("phase", "Phase", &["minimum", "linear"], 0, "Minimum adds no delay; linear keeps every frequency in time and adds delay.").structural(),
    Control::choice("resolution", "Resolution", &["low", "medium", "high"], 1, "Linear phase only: higher follows narrow low bands more closely and delays more.").structural(),
];

const BAND: &[Control] = &[
    Control::switch("on", "On", true, "Turns the band on or off."),
    Control::switch("solo", "Solo", false, "Plays only the range this band works on."),
    Control::choice("type", "Type", &["bell", "prop_bell", "low_shelf", "high_shelf", "tilt", "band_shelf", "notch", "highpass", "lowpass", "low_pair", "high_pair"], 0, "The shape of the band.").fixed(),
    Control::log("hz", "Frequency", "Hz", 10.0, 20000.0, 1000.0, 1.0, "Centre or corner frequency."),
    Control::linear("db", "Gain", "dB", -30.0, 30.0, 0.0, 0.1, "Lift or cut; a tilt goes from minus half of it to plus half."),
    Control::log("q", "Q", "", 0.1, 40.0, core::f64::consts::FRAC_1_SQRT_2, 0.001, "Higher is narrower; 0.707 gives a shelf or pass without a bump. Shelves stop at 2."),
    Control::choice("slope", "Slope", &["6", "12", "18", "24", "30", "36", "42", "48"], 1, "High- and low-pass steepness in dB per octave.").fixed(),
    Control::linear("cut_db", "Cut", "dB", 0.0, 30.0, 0.0, 0.1, "Shelf pairs only: the cut that works against the lift."),
    Control::choice("channel", "Channels", &["stereo", "mid", "side", "left", "right"], 0, "Which part of the stereo sound the band changes.").fixed(),
    Control::switch("moves", "Moves with level", false, "The band's gain follows the level; needs a type with a gain."),
    Control::linear("threshold_db", "Threshold", "dB", -80.0, 0.0, -30.0, 0.1, "Level in the band where it starts to move, in dB of full scale."),
    Control::linear("range_db", "Range", "dB", -30.0, 30.0, 0.0, 0.1, "Most the band moves from its gain: above zero it lifts, below it cuts."),
    Control::log("ratio", "Ratio", ":1", 1.0, 20.0, 2.0, 0.1, "How strongly it follows: 2 moves half a dB per dB past the threshold."),
    Control::log("attack_ms", "Attack", "ms", 0.1, 500.0, 10.0, 0.1, "Time to cover 63 percent of a move away from rest."),
    Control::log("release_ms", "Release", "ms", 5.0, 3000.0, 120.0, 1.0, "Time to cover 63 percent of the way back."),
    Control::linear("knee_db", "Knee", "dB", 0.0, 24.0, 6.0, 0.1, "Width of the soft start around the threshold."),
    Control::choice("direction", "When", &["above", "below"], 0, "Moves when the level is above or below the threshold."),
    Control::choice("detect", "Listens in", &["band", "full"], 0, "Hears only the band's range, or everything.").fixed(),
    Control::linear("key_band", "Listens where", "", 0.0, BANDS as f64, 0.0, 1.0, "0 listens where this band is; a number listens where that band is.").fixed(),
];

const METERS: &[&str] = &[
    "move_1", "move_2", "move_3", "move_4", "move_5", "move_6", "move_7", "move_8", "move_9", "move_10", "move_11", "move_12",
    "move_13", "move_14", "move_15", "move_16", "move_17", "move_18", "move_19", "move_20", "move_21", "move_22", "move_23", "move_24",
];

/// The band's curve with its gain after `amount` and `moved` dB of movement.
pub fn band_of(values: &[f64], amount: f64, moved: f64) -> Band {
    let shape = SHAPES[(values[TYPE] as usize).min(SHAPES.len() - 1)];
    let scale = amount / 100.0;
    let db = if shape.has_gain() { ((values[DB] + moved) * scale).clamp(-LIMIT_DB, LIMIT_DB) } else { 0.0 };
    Band { shape, hz: values[HZ], db, q: values[Q], order: values[SLOPE] as usize + 1, cut_db: (values[CUT] * scale).min(LIMIT_DB) }
}

fn moving(values: &[f64]) -> bool {
    values[ON] >= 0.5 && values[MOVES] >= 0.5 && values[RANGE] != 0.0 && SHAPES[(values[TYPE] as usize).min(SHAPES.len() - 1)].has_gain()
}

/// Ends a tail: both states of a filter drop to zero together. Zeroing one of
/// them alone would leave a low filter creeping for seconds.
#[inline]
fn rest(s: &mut [f64; 2]) {
    if s[0].abs() < 1e-18 && s[1].abs() < 1e-18 {
        *s = [0.0; 2];
    }
}

/// A second-order filter in state-space form (the trapezoidal state-variable
/// filter of Simper and Zavalishin, rearranged), so that the output does not
/// wait for the state.
#[derive(Clone, Copy, Default)]
struct Svf {
    /// Next state from the state and the input, one row per state.
    p: [f64; 6],
    /// Output from input and state.
    d: [f64; 3],
}

/// The same, ready to run both channels.
#[derive(Clone, Copy)]
struct Wide {
    p: [Pair; 6],
    d: [Pair; 3],
}

impl Svf {
    /// From the frequency and damping, and the weights of input, band and low
    /// output.
    fn new(g: f64, k: f64, c: [f64; 3]) -> Svf {
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;
        let d = [c[0] + c[1] * a2 + c[2] * a3, c[1] * a1 + c[2] * a2, c[2] * (1.0 - a3) - c[1] * a2];
        Svf { p: [2.0 * a1 - 1.0, -2.0 * a2, 2.0 * a2, 2.0 * a2, 1.0 - 2.0 * a3, 2.0 * a3], d }
    }

    fn wide(&self) -> Wide {
        Wide { p: self.p.map(Pair::splat), d: self.d.map(Pair::splat) }
    }
}

impl Wide {
    #[inline(always)]
    fn tick(&self, v: Pair, s1: &mut Pair, s2: &mut Pair) -> Pair {
        let y = v * self.d[0] + *s1 * self.d[1] + *s2 * self.d[2];
        let a = *s1 * self.p[0] + *s2 * self.p[1] + v * self.p[2];
        let b = *s1 * self.p[3] + *s2 * self.p[4] + v * self.p[5];
        (*s1, *s2) = (a, b);
        y
    }
}

/// What a band's own range lets through. Both channels side by side.
#[derive(Clone, Copy, Default)]
struct Listen {
    f: Svf,
    s1: Pair,
    s2: Pair,
}

impl Listen {
    fn set(&mut self, shape: Shape, hz: f64, q: f64, full: bool) {
        let low = [0.0, 0.0, 1.0];
        let (mix, q) = match shape {
            _ if full => ([1.0, 0.0, 0.0], 1.0),
            Shape::LowShelf | Shape::LowPair | Shape::HighPass => (low, core::f64::consts::FRAC_1_SQRT_2),
            Shape::HighShelf | Shape::HighPair | Shape::LowPass => ([1.0, -1.0, -1.0], core::f64::consts::FRAC_1_SQRT_2),
            Shape::Tilt => ([1.0, 0.0, 0.0], 1.0),
            _ => ([0.0, 1.0, 0.0], q),
        };
        let g = tan(PI * hz.min(RATE * 0.45) / RATE);
        let k = 1.0 / q;
        // Band output scaled to unity at its centre; high = input - k band - low.
        let mix = if mix == [1.0, -1.0, -1.0] { [1.0, -k, -1.0] } else { [mix[0], mix[1] * k, mix[2]] };
        self.f = Svf::new(g, k, mix);
    }
    fn clear(&mut self) {
        (self.s1, self.s2) = (Pair::default(), Pair::default());
    }
    /// Ends a tail, channel by channel.
    fn rest(&mut self) {
        let (s1, s2) = (self.s1.get(), self.s2.get());
        let mut both = [[s1[0], s2[0]], [s1[1], s2[1]]];
        for s in &mut both {
            rest(s);
        }
        (self.s1, self.s2) = (Pair::new(both[0][0], both[1][0]), Pair::new(both[0][1], both[1][1]));
    }
    #[inline]
    fn tick(&mut self, x: Pair) -> Pair {
        self.f.wide().tick(x, &mut self.s1, &mut self.s2)
    }
}

const WINDOW: usize = 512;

/// The largest value of the last `span` samples, in a few comparisons a sample
/// whatever the span (van Herk 1992; Gil and Werman 1993): the largest so far
/// of the block now filling against the largest rest of the block before.
#[derive(Clone)]
struct Peaks {
    /// The last samples, to start a block from.
    past: [f32; WINDOW],
    /// The largest of the block before, from each place to its end.
    after: [f32; WINDOW + 1],
    head: usize,
    now: f32,
    at: usize,
    span: usize,
}

impl Peaks {
    fn new() -> Peaks {
        Peaks { past: [0.0; WINDOW], after: [0.0; WINDOW + 1], head: 0, now: 0.0, at: 0, span: 0 }
    }
    /// Takes the last `span` samples as the block before.
    fn turn(&mut self) {
        let mut largest = 0.0f32;
        self.after[self.span] = 0.0;
        for i in (0..self.span).rev() {
            let x = self.past[(self.head + WINDOW - self.span + i) % WINDOW];
            largest = if x > largest { x } else { largest };
            self.after[i] = largest;
        }
        self.now = 0.0;
        self.at = 0;
    }
    fn set_span(&mut self, span: usize) {
        if span != self.span {
            self.span = span;
            self.turn();
        }
    }
    #[inline]
    fn tick(&mut self, x: f32) -> f32 {
        self.past[self.head] = x;
        self.head = (self.head + 1) % WINDOW;
        if self.span == 1 {
            return x;
        }
        self.now = if x > self.now { x } else { self.now };
        self.at += 1;
        let before = self.after[self.at];
        let out = if before > self.now { before } else { self.now };
        if self.at == self.span {
            self.turn();
        }
        out
    }
}

/// The gain computer of a moving band, worked out as far as its settings go.
#[derive(Clone, Copy, Default)]
struct Law {
    below: bool,
    threshold: f64,
    knee: f64,
    /// Parts of the knee formula.
    half: f64,
    over_twice: f64,
    slope: f64,
    range: f64,
    /// Peaks on this side of the line ask for nothing, without taking a
    /// logarithm to find out.
    line: f32,
}

impl Law {
    fn new(values: &[f64; WIDTH]) -> Law {
        let below = values[DIRECTION] >= 0.5;
        let (threshold, knee) = (values[THRESHOLD], values[KNEE]);
        let half = knee * 0.5;
        // A little on the safe side of where the knee starts.
        let edge = if below { threshold + half + 0.01 } else { threshold - half - 0.01 };
        Law { below, threshold, knee, half, over_twice: if knee > 0.0 { 0.5 / knee } else { 0.0 }, slope: 1.0 - 1.0 / values[RATIO].max(1.0), range: values[RANGE], line: db_to_lin(edge) as f32 }
    }

    /// How far the band wants to move for a peak.
    #[inline]
    fn wanted(&self, peak: f32) -> f64 {
        let nothing = if self.below { peak >= self.line } else { peak <= self.line };
        if nothing {
            return 0.0f64.copysign(self.range);
        }
        let level = db_fast((peak as f64).max(1e-12));
        let over = if self.below { self.threshold - level } else { level - self.threshold };
        let past = if 2.0 * over <= -self.knee {
            0.0
        } else if 2.0 * over >= self.knee {
            over
        } else {
            (over + self.half) * (over + self.half) * self.over_twice
        };
        (past * self.slope).min(self.range.abs()).copysign(self.range)
    }
}

/// Gain table of a moving band: one design every half dB.
const STEP_DB: f64 = 0.5;
const ENTRIES: usize = (2.0 * LIMIT_DB / STEP_DB) as usize + 2;

type Set = [Section; SECTIONS];
const OPEN: Set = [Section::THROUGH; SECTIONS];

#[inline]
/// The first `n` sections of `b` into `a`.
fn take(a: &mut Set, b: &Set, n: usize) {
    for i in 0..n {
        a[i].take(&b[i]);
    }
}

/// A section as the sound runs through it: the filter, then its correction taps.
#[derive(Clone, Copy, Default)]
struct Fast {
    f: Svf,
    t: [f64; TAPS],
    /// Taps that run; none when the correction is a gain held in the filter.
    len: usize,
}

impl Fast {
    /// `still` folds a correction that is only a gain into the filter.
    fn new(s: &Section, still: bool) -> Fast {
        // Mix of input, band and low output.
        let mut f = Svf::new(s.g, s.k, [s.mh, s.mb - s.mh * s.k, s.ml - s.mh]);
        let mut len = s.len;
        if still && len == 1 {
            for v in &mut f.d {
                *v *= s.taps[0];
            }
            len = 0;
        }
        Fast { f, t: s.taps, len }
    }

    /// The step per sample that reaches `to` after `samples`.
    fn toward(&self, to: &Fast, samples: f64) -> Fast {
        let one = 1.0 / samples;
        let mut out = *self;
        for i in 0..6 {
            out.f.p[i] = (to.f.p[i] - self.f.p[i]) * one;
        }
        for i in 0..3 {
            out.f.d[i] = (to.f.d[i] - self.f.d[i]) * one;
        }
        for i in 0..TAPS {
            out.t[i] = (to.t[i] - self.t[i]) * one;
        }
        out
    }
}

/// What one section remembers, both channels side by side.
#[derive(Clone, Copy, Default)]
struct Memory {
    s1: Pair,
    s2: Pair,
    z: [Pair; TAPS - 1],
}

impl Memory {
    /// Ends a tail: everything drops to zero together.
    fn rest(&mut self) {
        if self.s1.tiny() && self.s2.tiny() && self.z.iter().all(|z| z.tiny()) {
            *self = Memory::default();
        }
    }

    fn is_still(&self) -> bool {
        self.s1.is_zero() && self.s2.is_zero() && self.z.iter().all(|z| z.is_zero())
    }

    /// Clears the taps' memory past the ones that run.
    fn keep(&mut self, len: usize) {
        for z in self.z.iter_mut().skip(len.saturating_sub(1)) {
            *z = Pair::default();
        }
    }

    /// The correction taps in transposed form.
    fn taps(&mut self, t: &[f64; TAPS], len: usize, sound: &mut [Pair]) {
        match len {
            0 => {}
            1 => self.fir::<1>(t, sound),
            2 => self.fir::<2>(t, sound),
            3 => self.fir::<3>(t, sound),
            4 => self.fir::<4>(t, sound),
            5 => self.fir::<5>(t, sound),
            6 => self.fir::<6>(t, sound),
            7 => self.fir::<7>(t, sound),
            _ => self.fir::<8>(t, sound),
        }
    }

    fn fir<const L: usize>(&mut self, t: &[f64; TAPS], sound: &mut [Pair]) {
        let t: [Pair; L] = std::array::from_fn(|k| Pair::splat(t[k]));
        let mut z: [Pair; L] = std::array::from_fn(|k| if k + 1 < L { self.z[k] } else { Pair::default() });
        for x in sound.iter_mut() {
            let m = *x;
            *x = m * t[0] + z[0];
            for k in 1..L {
                z[k - 1] = if k + 1 < L { m * t[k] + z[k] } else { m * t[k] };
            }
        }
        for k in 1..L {
            self.z[k - 1] = z[k - 1];
        }
    }

    /// One section whose coefficients move by `step` before each sample.
    fn glide(&mut self, fast: &mut Fast, step: &Fast, sound: &mut [Pair]) {
        match fast.len {
            0 | 1 => self.glide_taps::<1>(fast, step, sound),
            2 => self.glide_taps::<2>(fast, step, sound),
            3 => self.glide_taps::<3>(fast, step, sound),
            4 => self.glide_taps::<4>(fast, step, sound),
            5 => self.glide_taps::<5>(fast, step, sound),
            6 => self.glide_taps::<6>(fast, step, sound),
            7 => self.glide_taps::<7>(fast, step, sound),
            _ => self.glide_taps::<8>(fast, step, sound),
        }
    }

    fn glide_taps<const L: usize>(&mut self, fast: &mut Fast, step: &Fast, sound: &mut [Pair]) {
        let (mut f, more) = (fast.f.wide(), step.f.wide());
        let mut t: [Pair; L] = std::array::from_fn(|k| Pair::splat(fast.t[k]));
        let step: [Pair; L] = std::array::from_fn(|k| Pair::splat(step.t[k]));
        let (mut s1, mut s2) = (self.s1, self.s2);
        let mut z: [Pair; L] = std::array::from_fn(|k| if k + 1 < L { self.z[k] } else { Pair::default() });
        for x in sound.iter_mut() {
            for i in 0..6 {
                f.p[i] = f.p[i] + more.p[i];
            }
            for i in 0..3 {
                f.d[i] = f.d[i] + more.d[i];
            }
            let y = f.tick(*x, &mut s1, &mut s2);
            for k in 0..L {
                t[k] = t[k] + step[k];
            }
            *x = y * t[0] + z[0];
            for k in 1..L {
                z[k - 1] = if k + 1 < L { y * t[k] + z[k] } else { y * t[k] };
            }
        }
        for i in 0..6 {
            fast.f.p[i] = f.p[i].get()[0];
        }
        for i in 0..3 {
            fast.f.d[i] = f.d[i].get()[0];
        }
        for k in 0..L {
            fast.t[k] = t[k].get()[0];
        }
        (self.s1, self.s2) = (s1, s2);
        for k in 1..L {
            self.z[k - 1] = z[k - 1];
        }
    }
}

/// The filters of `N` settled sections in series, taken together so that they
/// overlap in the processor, then their taps.
fn chain<const N: usize>(bands: &mut [State], from: &[(usize, usize); 4], sound: &mut [Pair]) {
    let f: [Wide; N] = std::array::from_fn(|i| bands[from[i].0].fast[from[i].1].f.wide());
    let mut s1: [Pair; N] = std::array::from_fn(|i| bands[from[i].0].memory[from[i].1].s1);
    let mut s2: [Pair; N] = std::array::from_fn(|i| bands[from[i].0].memory[from[i].1].s2);
    for x in sound.iter_mut() {
        let mut v = *x;
        for k in 0..N {
            v = f[k].tick(v, &mut s1[k], &mut s2[k]);
        }
        *x = v;
    }
    for i in 0..N {
        let (b, k) = from[i];
        let s = &mut bands[b];
        (s.memory[k].s1, s.memory[k].s2) = (s1[i], s2[i]);
        s.memory[k].taps(&s.fast[k].t, s.fast[k].len, sound);
    }
}

/// Settled stereo sections waiting to run together, as (band, section).
#[derive(Default)]
struct Batch {
    from: [(usize, usize); 4],
    count: usize,
}

impl Batch {
    fn add(&mut self, band: usize, section: usize, bands: &mut [State], sound: &mut [Pair]) {
        self.from[self.count] = (band, section);
        self.count += 1;
        if self.count == 4 {
            self.run(bands, sound);
        }
    }

    fn run(&mut self, bands: &mut [State], sound: &mut [Pair]) {
        match self.count {
            0 => {}
            1 => chain::<1>(bands, &self.from, sound),
            2 => chain::<2>(bands, &self.from, sound),
            3 => chain::<3>(bands, &self.from, sound),
            _ => chain::<4>(bands, &self.from, sound),
        }
        self.count = 0;
    }
}

struct State {
    values: [f64; WIDTH],
    /// Settings changed since the sections were made.
    dirty: bool,
    /// What `rest` and the table were made for.
    made: Option<([f64; WIDTH], f64)>,
    /// Coefficients move from `from` to `to` over `len` samples.
    from: Set,
    to: Set,
    now: Set,
    fast: [Fast; SECTIONS],
    /// Change of `fast` per sample until the next of its points.
    step: [Fast; SECTIONS],
    len: u32,
    done: u32,
    used: usize,
    /// Sections that can be anything but open.
    reach: usize,
    /// `fast` is still that of a glide, not yet that of the band at rest.
    stale: bool,
    channel: usize,
    memory: [Memory; SECTIONS],
    /// The exact design without movement.
    rest: Set,
    /// Where the band is about to move.
    next: Set,
    table: Vec<Set>,
    known: Vec<bool>,
    moves: bool,
    listen: Listen,
    law: Law,
    peaks: Peaks,
    span: usize,
    attack: f64,
    release: f64,
    /// The last peak heard and the movement it asks for.
    heard: (f32, f64),
    /// Silent samples the detector has heard since its last sound, and control
    /// steps without movement since the last one.
    deaf: usize,
    calm: usize,
    /// Movement now, in dB, and what the sound uses (later in linear phase).
    env: f64,
    moved: f64,
    later: Vec<f32>,
    solo: Listen,
    solo_at: f64,
}

impl State {
    /// Nothing ringing, moving or waiting: silence would leave it as it is.
    fn settled(&self) -> bool {
        !self.dirty
            && self.values[SOLO] < 0.5
            && self.done >= self.len
            && self.memory[..self.used].iter().all(Memory::is_still)
            && (!self.moves
                || (self.env == 0.0
                    && self.moved == 0.0
                    && self.calm > self.later.len()
                    && self.deaf >= WINDOW
                    && self.law.wanted(0.0) == 0.0
                    && self.listen.s1.is_zero()
                    && self.listen.s2.is_zero()))
    }
}

struct Eq {
    designer: Designer,
    bands: Vec<State>,
    amount: f64,
    linear: Option<Box<Linear>>,
    curve_dirty: bool,
    /// The untouched sound in time with the linear filter.
    dry: Vec<[f32; 2]>,
    dry_at: usize,
    later_at: usize,
    fresh: bool,
    solo_at: f64,
    /// The song position the next call starts at, if none is left out.
    next_frame: i64,
    /// The sound of one call, with and without the bands.
    sound: [Pair; CHUNK],
    plain: [Pair; CHUNK],
}

/// Lets a test run the EQ without rests, and count the ones it would take.
#[cfg(test)]
pub(crate) mod rests {
    use std::cell::Cell;
    thread_local! {
        pub static REFUSED: Cell<bool> = const { Cell::new(false) };
        pub static TAKEN: Cell<usize> = const { Cell::new(0) };
    }
}

const SLOW: u32 = 480;
const QUICK: u32 = 64;

impl Eq {
    /// The curve the static part of band `b` should have, as IIR sections.
    fn design(designer: &Designer, s: &State, amount: f64, linear: bool, moved: f64) -> Set {
        if s.values[ON] < 0.5 {
            return OPEN;
        }
        let mut band = band_of(&s.values, amount, moved);
        if linear {
            // The long filter holds the still curve; here only the movement.
            if moved == 0.0 {
                return OPEN;
            }
            if band.shape == Shape::PropBell {
                band.q = proportional_q(band.q, band_of(&s.values, amount, 0.0).db);
                band.shape = Shape::Bell;
            }
            band.db = (moved * amount / 100.0).clamp(-LIMIT_DB, LIMIT_DB);
            band.cut_db = 0.0;
        }
        designer.band(&band).0
    }

    /// Starts to move to `next` over `len` samples.
    fn glide(s: &mut State, len: u32) {
        for i in 0..s.reach {
            // Fade towards nothing on the poles that are there, and in on the new ones.
            if s.next[i].is_through() {
                let open = s.now[i].open();
                s.next[i].take(&open);
            }
            if s.now[i].is_through() {
                let open = s.next[i].open();
                s.now[i].take(&open);
            }
        }
        take(&mut s.from, &s.now, s.reach);
        take(&mut s.to, &s.next, s.reach);
        s.done = 0;
        s.len = len.max(1);
        s.stale = false;
        s.used = Self::count(s);
        for k in 0..s.used {
            s.fast[k] = Fast::new(&s.now[k], false);
        }
        Self::ramp(s);
    }

    /// The next stretch of a glide, at most to the next control tick: the
    /// designs are interpolated there and the running form moves in a straight
    /// line towards them.
    fn ramp(s: &mut State) {
        let samples = (s.len - s.done).min(CHUNK as u32);
        let t = (s.done + samples) as f64 / s.len as f64;
        for k in 0..s.used {
            let longest = s.now[k].len;
            s.now[k].set_between(&s.from[k], &s.to[k], t);
            let target = Fast::new(&s.now[k], false);
            let len = longest.max(target.len);
            s.memory[k].keep(len.max(s.fast[k].len));
            s.fast[k].len = len;
            s.step[k] = s.fast[k].toward(&target, samples as f64);
        }
    }

    /// The glide has arrived.
    fn settle(s: &mut State) {
        take(&mut s.now, &s.to, s.reach);
        s.done = 0;
        s.len = 0;
        s.used = Self::count(s);
        for k in 0..s.reach {
            if s.to[k].is_through() {
                s.memory[k] = Memory::default();
            }
        }
        s.stale = true;
    }

    /// Takes on `next` at once.
    fn jump(s: &mut State) {
        take(&mut s.to, &s.next, s.reach);
        Self::settle(s);
    }

    /// The running form of a band that stays as it is.
    fn hold(s: &mut State) {
        for k in 0..s.used {
            s.fast[k] = Fast::new(&s.now[k], true);
            s.memory[k].keep(s.fast[k].len);
        }
        s.stale = false;
    }

    /// Sections a band has to run.
    fn count(s: &State) -> usize {
        let busy = |i: usize| !s.now[i].is_through() || !s.to[i].is_through();
        let n = (0..s.reach).rev().find(|&i| busy(i)).map_or(0, |i| i + 1);
        if s.moves && n == 0 { 1 } else { n }
    }

    /// New settings: the sections, the detector and the table of band `b`.
    fn apply(&mut self, b: usize, fresh: bool) {
        let linear = self.linear.is_some();
        let other = {
            let key = crate::math::round(self.bands[b].values[KEY_BAND]) as usize;
            if key >= 1 && key <= self.bands.len() { key - 1 } else { b }
        };
        let region = band_of(&self.bands[other].values, self.amount, 0.0);
        let s = &mut self.bands[b];
        s.dirty = false;
        s.heard = (-1.0, 0.0);
        let moved_before = s.moves;
        let reshaped = s.made.is_some_and(|(v, _)| v[TYPE] != s.values[TYPE] || v[SLOPE] != s.values[SLOPE]);
        s.moves = moving(&s.values);
        let full = s.values[DETECT] >= 0.5;
        s.listen.set(region.shape, region.hz, region.q, full);
        s.span = if full { 240 } else { ((RATE * 0.5 / region.hz) as usize).clamp(1, WINDOW - 32) };
        s.law = Law::new(&s.values);
        s.attack = time_coef(s.values[ATTACK], RATE);
        s.release = time_coef(s.values[RELEASE], RATE);
        let own = band_of(&s.values, self.amount, 0.0);
        s.solo.set(own.shape, own.hz, own.q, false);
        // Sections past `reach` pass everything through and are left alone.
        let mut analog = [Analog::default(); SECTIONS];
        s.reach = sections(&own, &mut analog).max(Self::count(s)).max(1);
        if s.made != Some((s.values, self.amount)) {
            s.made = Some((s.values, self.amount));
            s.known.fill(false);
            s.rest = Self::design(&self.designer, s, self.amount, linear, 0.0);
        }
        let channel = s.values[CHANNEL] as usize;
        if fresh {
            s.channel = channel;
            take(&mut s.next, &s.rest, s.reach);
            Self::jump(s);
        } else if channel != s.channel {
            // Fade out where it was, then come in where it goes.
            if Self::count(s) == 0 {
                s.channel = channel;
                s.memory = Default::default();
                take(&mut s.next, &s.rest, s.reach);
                Self::glide(s, SLOW);
            } else {
                take(&mut s.next, &OPEN, s.reach);
                Self::glide(s, SLOW);
                s.dirty = true;
            }
        } else if !s.moves || s.env == 0.0 {
            take(&mut s.next, &s.rest, s.reach);
            // Another shape, or a moving band that stops, takes its time.
            let big = reshaped || (moved_before && !s.moves) || (0..s.reach).any(|i| s.now[i].is_through() != s.next[i].is_through());
            Self::glide(s, if big { SLOW } else { QUICK });
        }
        if !s.moves {
            s.env = 0.0;
            s.moved = 0.0;
            s.later.fill(0.0);
        }
        s.used = Self::count(s);
        if s.done >= s.len {
            Self::hold(s);
        }
    }

    /// The sections of a moving band at its present movement.
    fn follow(&mut self, b: usize) {
        let linear = self.linear.is_some();
        let amount = self.amount;
        let s = &mut self.bands[b];
        let moved = s.moved;
        let reach = s.reach;
        if moved.abs() < 1e-4 {
            take(&mut s.next, &s.rest, reach);
        } else {
            let gain = if linear { moved * amount / 100.0 } else { (s.values[DB] + moved) * amount / 100.0 };
            let place = (gain.clamp(-LIMIT_DB, LIMIT_DB) + LIMIT_DB) / STEP_DB;
            let low = (place as usize).min(ENTRIES - 2);
            for k in low..=low + 1 {
                Self::entry(&self.designer, s, amount, linear, k);
            }
            let t = (place - low as f64).clamp(0.0, 1.0);
            for i in 0..reach {
                let (a, c) = (&s.table[low][i], &s.table[low + 1][i]);
                match (a.is_through(), c.is_through()) {
                    (true, true) => s.next[i].take(c),
                    (true, false) => s.next[i].set_between(&c.open(), c, t),
                    (false, true) => s.next[i].set_between(a, &a.open(), t),
                    (false, false) => s.next[i].set_between(a, c, t),
                }
            }
        }
        if s.next[..reach] != s.to[..reach] || s.now[..reach] != s.to[..reach] {
            Self::glide(s, CHUNK as u32);
        }
        s.used = Self::count(s);
    }

    /// Makes entry `k` of the table of a moving band, if it is not there yet.
    fn entry(designer: &Designer, s: &mut State, amount: f64, linear: bool, k: usize) {
        if s.known[k] {
            return;
        }
        let gain = k as f64 * STEP_DB - LIMIT_DB;
        // The movement that gives this gain.
        let scale = amount / 100.0;
        let moved = if scale == 0.0 { 0.0 } else if linear { gain / scale } else { gain / scale - s.values[DB] };
        s.table[k] = Self::design(designer, s, amount, linear, moved);
        s.known[k] = true;
    }

    /// Makes what the settings can already tell, so that playing has little
    /// left to design.
    fn prepare(&mut self) {
        let linear = self.linear.is_some();
        for b in 0..self.bands.len() {
            self.apply(b, true);
            let s = &mut self.bands[b];
            if s.moves {
                let from = if linear { 0.0 } else { s.values[DB] };
                let place = |db: f64| ((db * self.amount / 100.0).clamp(-LIMIT_DB, LIMIT_DB) + LIMIT_DB) / STEP_DB;
                let (a, c) = (place(from), place(from + s.values[RANGE]));
                for k in a.min(c) as usize..=(a.max(c) as usize + 1).min(ENTRIES - 1) {
                    Self::entry(&self.designer, s, self.amount, linear, k);
                }
            }
        }
    }

    fn still(&self) -> impl Iterator<Item = (Band, usize)> + '_ {
        self.bands.iter().filter(|s| s.values[ON] >= 0.5).map(|s| (band_of(&s.values, self.amount, 0.0), s.values[CHANNEL] as usize))
    }

    /// Builds the linear filter for the settings: afresh for a start or a jump,
    /// otherwise to be faded in.
    fn rebuild_curve(&mut self, start: bool) {
        let Some(mut linear) = self.linear.take() else { return };
        linear.wanted.clear();
        for w in self.still() {
            linear.wanted.push(w);
        }
        if start {
            linear.start();
        } else {
            linear.begin();
        }
        self.linear = Some(linear);
        self.curve_dirty = false;
    }

    /// Once every 16 samples of the song.
    fn control(&mut self, frame: i64) {
        let quick = frame.rem_euclid(QUICK as i64) == 0;
        for b in 0..self.bands.len() {
            if self.bands[b].dirty && quick {
                self.apply(b, false);
            }
            if self.linear.is_some() {
                let s = &mut self.bands[b];
                let at = self.later_at % s.later.len().max(1);
                if !s.later.is_empty() {
                    s.moved = s.later[at] as f64;
                    s.later[at] = s.env as f32;
                }
            } else {
                self.bands[b].moved = self.bands[b].env;
            }
            let s = &mut self.bands[b];
            s.calm = if s.env == 0.0 && s.moved == 0.0 { s.calm.saturating_add(1) } else { 0 };
            if s.moves {
                self.follow(b);
            }
        }
        self.later_at = self.later_at.wrapping_add(1);
        if frame.rem_euclid(8 * CHUNK as i64) == 0 {
            for s in &mut self.bands {
                for m in &mut s.memory[..s.used] {
                    m.rest();
                }
                s.listen.rest();
                s.solo.rest();
            }
        }
        if self.linear.as_ref().is_some_and(|l| l.idle()) && self.curve_dirty && quick {
            self.rebuild_curve(false);
        }
        if let Some(l) = &mut self.linear {
            if frame.rem_euclid(2 * CHUNK as i64) == 0 {
                l.advance();
            }
        }
    }

}

impl Tool for Eq {
    fn latency(&self) -> usize {
        self.linear.as_ref().map_or(0, |l| l.delay())
    }

    fn reset(&mut self) {
        for s in &mut self.bands {
            s.memory = Default::default();
            s.heard = (-1.0, 0.0);
            s.listen.clear();
            s.solo.clear();
            s.peaks = Peaks::new();
            s.env = 0.0;
            s.moved = 0.0;
            s.deaf = 0;
            s.calm = 0;
            s.later.fill(0.0);
            s.solo_at = 0.0;
        }
        if let Some(l) = &mut self.linear {
            l.reset();
        }
        self.dry.fill([0.0; 2]);
        self.dry_at = 0;
        self.later_at = 0;
        self.solo_at = 0.0;
        self.fresh = true;
    }

    fn update(&mut self, p: &Params) {
        let amount = p.get(AMOUNT);
        let all = amount != self.amount;
        self.amount = amount;
        self.curve_dirty |= all;
        for b in 0..self.bands.len() {
            let s = &mut self.bands[b];
            let mut changed = all;
            let mut shape = all;
            for c in 0..WIDTH {
                let v = p.item(0, b, c);
                if v != s.values[c] {
                    s.values[c] = v;
                    changed = true;
                    shape |= matches!(c, ON | TYPE | HZ | DB | Q | SLOPE | CUT | CHANNEL);
                }
            }
            s.dirty |= changed;
            self.curve_dirty |= shape;
        }
        // A band that listens where another band is follows that band.
        for b in 0..self.bands.len() {
            let key = crate::math::round(self.bands[b].values[KEY_BAND]) as usize;
            if key >= 1 && key <= self.bands.len() && self.bands[key - 1].dirty {
                self.bands[b].dirty = true;
            }
        }
    }

    fn settled(&self) -> bool {
        #[cfg(test)]
        if rests::REFUSED.get() {
            return false;
        }
        let rested = !self.fresh
            && self.solo_at == 0.0
            && self.linear.as_ref().is_none_or(|l| !self.curve_dirty && l.settled())
            && self.bands.iter().all(State::settled);
        #[cfg(test)]
        if rested {
            rests::TAKEN.set(rests::TAKEN.get() + 1);
        }
        rested
    }

    fn process(&mut self, io: &mut Io) {
        // After a rest the blocks of the linear filter are lined up with the song
        // again, as if it had run through: everything in it was silent.
        if !self.fresh && io.frame != self.next_frame {
            if let Some(l) = self.linear.as_mut().filter(|l| l.settled()) {
                l.align(io.frame);
            }
        }
        self.next_frame = io.frame + io.len() as i64;
        if self.fresh {
            self.fresh = false;
            for b in 0..self.bands.len() {
                self.apply(b, true);
                let s = &mut self.bands[b];
                s.solo_at = if s.values[SOLO] >= 0.5 { 1.0 } else { 0.0 };
            }
            self.solo_at = if self.bands.iter().any(|s| s.values[SOLO] >= 0.5) { 1.0 } else { 0.0 };
            self.rebuild_curve(true);
            let frame = io.frame;
            if let Some(l) = &mut self.linear {
                l.align(frame);
            }
        }
        let n = io.len();
        let mut at = 0;
        while at < n {
            let frame = io.frame + at as i64;
            if frame.rem_euclid(CHUNK as i64) == 0 {
                self.control(frame);
            }
            // Up to the next control tick.
            let len = (CHUNK - frame.rem_euclid(CHUNK as i64) as usize).min(n - at);
            self.run(io, at, len);
            at += len;
        }
        for (b, s) in self.bands.iter().enumerate().take(io.meters.len()) {
            io.meters[b] = s.moved as f32;
        }
    }
}

impl Eq {
    /// What moving bands hear, sample by sample.
    fn detect(&mut self, io: &Io, at: usize, len: usize) {
        for (b, s) in self.bands.iter_mut().enumerate() {
            if !s.moves {
                continue;
            }
            let (left, right) = match io.item_key(0, b) {
                Some(k) => k,
                None => (&io.left[..], &io.right[..]),
            };
            let (left, right) = (&left[at..at + len], &right[at..at + len]);
            let mut heard = [0.0f32; CHUNK];
            let listen = s.listen.f.wide();
            let (mut s1, mut s2) = (s.listen.s1, s.listen.s2);
            let channel = s.channel;
            for ((out, &l), &r) in heard.iter_mut().zip(left).zip(right) {
                let (l, r) = (l as f64, r as f64);
                let x = match channel {
                    0 => Pair::new(l, r),
                    1 => Pair::new((l + r) * 0.5, 0.0),
                    2 => Pair::new((l - r) * 0.5, 0.0),
                    3 => Pair::new(l, 0.0),
                    _ => Pair::new(r, 0.0),
                };
                let [a, b] = listen.tick(x, &mut s1, &mut s2).get();
                let (a, b) = (a.abs(), b.abs());
                *out = if b > a { b as f32 } else { a as f32 };
            }
            (s.listen.s1, s.listen.s2) = (s1, s2);
            s.deaf = if heard[..len].iter().all(|&v| v == 0.0) { s.deaf.saturating_add(len) } else { 0 };
            s.peaks.set_span(s.span);
            let (mut env, mut last) = (s.env, s.heard);
            for &amplitude in &heard[..len] {
                let peak = s.peaks.tick(amplitude);
                if peak != last.0 {
                    last = (peak, s.law.wanted(peak));
                }
                let want = last.1;
                let c = if want.abs() > env.abs() { s.attack } else { s.release };
                env += c * (want - env);
                if env.abs() < 1e-9 {
                    env = 0.0;
                }
            }
            (s.env, s.heard) = (env, last);
        }
    }

    /// Runs one band over `sound`, moving its coefficients if they are on the way.
    fn sections(s: &mut State, sound: &mut [Pair]) {
        let mut from = 0;
        while s.done < s.len && from < sound.len() {
            // Up to the glide's next point or its end.
            let chunk = CHUNK as u32;
            let n = (chunk - s.done % chunk).min(s.len - s.done).min((sound.len() - from) as u32);
            for k in 0..s.used {
                s.memory[k].glide(&mut s.fast[k], &s.step[k], &mut sound[from..from + n as usize]);
            }
            s.done += n;
            from += n as usize;
            if s.done == s.len {
                Self::settle(s);
            } else if s.done % chunk == 0 {
                Self::ramp(s);
            }
        }
        if from == sound.len() {
            return;
        }
        if s.stale {
            Self::hold(s);
        }
        for k in 0..s.used {
            let f = s.fast[k].f.wide();
            let (mut s1, mut s2) = (s.memory[k].s1, s.memory[k].s2);
            for x in sound[from..].iter_mut() {
                *x = f.tick(*x, &mut s1, &mut s2);
            }
            (s.memory[k].s1, s.memory[k].s2) = (s1, s2);
            s.memory[k].taps(&s.fast[k].t, s.fast[k].len, &mut sound[from..]);
        }
    }

    fn run(&mut self, io: &mut Io, at: usize, len: usize) {
        self.detect(io, at, len);
        // Kept from call to call; `dry` is the sound the bands start from.
        let (y, dry) = (&mut self.sound, &mut self.plain);
        let mut silent = true;
        for j in 0..len {
            let (l, r) = (io.left[at + j] as f64, io.right[at + j] as f64);
            match &mut self.linear {
                Some(f) => {
                    let old = self.dry[self.dry_at];
                    self.dry[self.dry_at] = [l as f32, r as f32];
                    self.dry_at = (self.dry_at + 1) % self.dry.len();
                    let (a, b) = f.tick(l, r);
                    dry[j] = Pair::new(old[0] as f64, old[1] as f64);
                    y[j] = Pair::new(a, b);
                }
                None => {
                    dry[j] = Pair::new(l, r);
                    y[j] = dry[j];
                }
            }
            silent &= y[j].is_zero();
        }
        // Silence into filters that remember nothing stays silence.
        let silent = silent && self.bands.iter().all(|s| s.done >= s.len && s.memory[..s.used].iter().all(Memory::is_still));
        let mut batch = Batch::default();
        for b in 0..self.bands.len() {
            let s = &self.bands[b];
            if silent || (s.used == 0 && s.done >= s.len) {
                continue;
            }
            if s.channel == 0 && s.done >= s.len {
                if s.stale {
                    Self::hold(&mut self.bands[b]);
                }
                for k in 0..self.bands[b].used {
                    batch.add(b, k, &mut self.bands, &mut y[..len]);
                }
                continue;
            }
            // Bands before this one run first, so the order holds.
            batch.run(&mut self.bands, &mut y[..len]);
            let s = &mut self.bands[b];
            if s.channel == 0 {
                Self::sections(s, &mut y[..len]);
                continue;
            }
            let channel = s.channel;
            let mut part = [Pair::default(); CHUNK];
            for j in 0..len {
                let [l, r] = y[j].get();
                let v = match channel {
                    1 => (l + r) * 0.5,
                    2 => (l - r) * 0.5,
                    3 => l,
                    _ => r,
                };
                part[j] = Pair::new(v, 0.0);
            }
            let before = part;
            Self::sections(s, &mut part[..len]);
            for j in 0..len {
                let [mut l, mut r] = y[j].get();
                let now = part[j].get()[0];
                let change = now - before[j].get()[0];
                match channel {
                    1 => {
                        l += change;
                        r += change;
                    }
                    2 => {
                        l += change;
                        r -= change;
                    }
                    3 => l = now,
                    _ => r = now,
                }
                y[j] = Pair::new(l, r);
            }
        }
        batch.run(&mut self.bands, &mut y[..len]);
        let soloing = self.bands.iter().any(|s| s.values[SOLO] >= 0.5);
        if soloing || self.solo_at > 0.0 {
            let step = 1.0 / SLOW as f64;
            for j in 0..len {
                self.solo_at = (self.solo_at + if soloing { step } else { -step }).clamp(0.0, 1.0);
                let mut heard = Pair::default();
                for s in &mut self.bands {
                    let on = s.values[SOLO] >= 0.5;
                    s.solo_at = (s.solo_at + if on { step } else { -step }).clamp(0.0, 1.0);
                    if s.solo_at > 0.0 {
                        heard = heard + s.solo.tick(dry[j]) * s.solo_at;
                    }
                }
                y[j] = y[j] + (heard - y[j]) * self.solo_at;
            }
        }
        for j in 0..len {
            let [l, r] = y[j].get();
            io.left[at + j] = l as f32;
            io.right[at + j] = r as f32;
        }
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let count = params.count(0);
    let linear = params.get(PHASE) >= 0.5;
    let resolution = (params.get(RESOLUTION) as usize).min(2);
    let delay = if linear { delay_of(resolution) } else { 0 };
    let bands = (0..count)
        .map(|_| State {
            values: [f64::NAN; WIDTH],
            dirty: true,
            made: None,
            from: OPEN,
            to: OPEN,
            now: OPEN,
            fast: Default::default(),
            step: Default::default(),
            len: 0,
            done: 0,
            used: 0,
            reach: 1,
            stale: false,
            channel: 0,
            memory: Default::default(),
            rest: OPEN,
            next: OPEN,
            table: vec![OPEN; ENTRIES],
            known: vec![false; ENTRIES],
            moves: false,
            listen: Listen::default(),
            law: Law::default(),
            peaks: Peaks::new(),
            span: 1,
            attack: 1.0,
            release: 1.0,
            heard: (-1.0, 0.0),
            deaf: 0,
            calm: 0,
            env: 0.0,
            moved: 0.0,
            later: vec![0.0; delay / CHUNK],
            solo: Listen::default(),
            solo_at: 0.0,
        })
        .collect();
    let mut eq = Eq {
        designer: Designer::default(),
        bands,
        amount: params.get(AMOUNT),
        linear: linear.then(|| Box::new(Linear::new(resolution, count))),
        curve_dirty: false,
        dry: vec![[0.0; 2]; delay],
        dry_at: 0,
        later_at: 0,
        fresh: true,
        solo_at: 0.0,
        next_frame: 0,
        sound: [Pair::default(); CHUNK],
        plain: [Pair::default(); CHUNK],
    };
    eq.update(params);
    eq.prepare();
    Box::new(eq)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:eq",
    version: 1,
    label: "EQ",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[Group { name: "bands", label: "bands", max: BANDS, controls: BAND, keyed: true }],
    key: false,
    meters: METERS,
    auto: Auto::LEVEL,
    make,
}];

#[cfg(test)]
mod tests {
    use super::AMOUNT;
    use crate::testkit::*;

    const BUSY: &str = r#"{"bands":[{"id":"a","type":"highpass","hz":60,"slope":"24"},{"id":"b","hz":400,"db":-4,"q":2,"channel":"mid"},{"id":"c","type":"high_shelf","hz":8000,"db":3,"channel":"side"},{"id":"d","hz":2500,"db":2,"moves":true,"range_db":-9,"threshold_db":-40}]}"#;
    const FLAT: &str = r#"{"bands":[{"id":"a","hz":400},{"id":"b","type":"high_shelf","hz":8000},{"id":"c","type":"tilt"},{"id":"d","type":"band_shelf","channel":"side"}]}"#;

    /// Params with the level correction off, so a sweep is heard as it is.
    fn manual(p: &str) -> String {
        format!(r#"{p},"auto_level":false"#)
    }

    #[test]
    fn eq_keeps_every_tool_rule() {
        check_bypass("paw:eq", BUSY).unwrap();
        check_neutral("paw:eq", FLAT).unwrap();
        check_neutral("paw:eq", r#"{"bands":[]}"#).unwrap();
        check_delay("paw:eq", FLAT).unwrap();
        check_start_position("paw:eq", BUSY).unwrap();
        check_bad_input("paw:eq", BUSY, 48000 * 3).unwrap();
        check_sweep("paw:eq", &manual(r#"{"bands":[{"id":"a","hz":400,"db":6}]}"#), "bands.a.db", -18.0, 18.0).unwrap();
        check_sweep("paw:eq", &manual(r#"{"bands":[{"id":"a","db":9,"q":2}]}"#), "bands.a.hz", 1000.0, 8000.0).unwrap();
        check_sweep("paw:eq", &manual(r#"{"bands":[{"id":"a","hz":400,"db":9}]}"#), "bands.a.on", 0.0, 1.0).unwrap();
        let dynamic = r#"{"bands":[{"id":"a","hz":220,"moves":true,"range_db":-18,"threshold_db":-40,"ratio":8}]}"#;
        check_sweep("paw:eq", &manual(dynamic), "bands.a.moves", 1.0, 0.0).unwrap();
        check_sweep("paw:eq", &manual(dynamic), "bands.a.range_db", -18.0, 18.0).unwrap();
        check_sweep("paw:eq", &manual(r#"{"bands":[{"id":"a","hz":2000,"db":9}]}"#), "bands.a.solo", 0.0, 1.0).unwrap();
        check_sweep("paw:eq", &manual(r#"{"bands":[{"id":"a","hz":400,"db":9}]}"#), "amount_pct", 0.0, 200.0).unwrap();
        assert!(check_neutral("paw:eq", r#"{"bands":[{"id":"a","db":0.1}]}"#).is_err());
    }

    #[test]
    fn linear_phase_keeps_every_tool_rule() {
        let linear = |p: &str| p.replacen('{', r#"{"phase":"linear","#, 1);
        check_bypass("paw:eq", &linear(BUSY)).unwrap();
        check_neutral("paw:eq", &linear(FLAT)).unwrap();
        check_delay("paw:eq", &linear(FLAT)).unwrap();
        check_start_position("paw:eq", &linear(BUSY)).unwrap();
        check_bad_input("paw:eq", &linear(BUSY), 48000 * 3).unwrap();
        check_sweep("paw:eq", &manual(&linear(r#"{"bands":[{"id":"a","hz":400,"db":6}]}"#)), "bands.a.db", -18.0, 18.0).unwrap();
    }

    #[test]
    fn a_jump_with_an_automated_linear_curve_plays_like_a_fresh_start() {
        use crate::graph::{Graph, BLOCK};

        let song = r#"{"bpm":120,"tracks":{"A":{"automation":{"fx":[{"tool":"e","param":"bands.a.db","points":[[0,-12],[2,12]]}]},"fx":[{"fx":"paw:eq","id":"e","auto_level":false,"params":{"phase":"linear","bands":[{"id":"a","hz":500,"q":1}]}}]}}}"#;
        let sound = noise(BLOCK, 1, -12.0);
        let play = |g: &mut Graph, from: i64, blocks: usize| {
            g.seek(from);
            let mut out = Vec::new();
            for _ in 0..blocks {
                for c in 0..2 {
                    g.ext[0][c * BLOCK..(c + 1) * BLOCK].copy_from_slice(&sound[c][..BLOCK]);
                }
                g.run();
                let node = g.outputs.iter().find(|o| o.name == "A").unwrap().node;
                out.extend_from_slice(&g.bufs[node]);
            }
            out
        };
        let mut used = build(song).unwrap();
        play(&mut used, 0, 4 * 48000 / BLOCK);
        let jumped = play(&mut used, 24000, 48000 / BLOCK);
        let fresh = play(&mut build(song).unwrap(), 24000, 48000 / BLOCK);
        assert!(fresh.iter().any(|&v| v.abs() > 0.05));
        assert!(jumped == fresh, "a jump left something of the old filter");
    }

    #[test]
    fn the_largest_of_the_last_samples_matches_counting_them() {
        let mut peaks = super::Peaks::new();
        let sound = noise(6000, 5, -6.0);
        let mut seen: Vec<f32> = Vec::new();
        let mut span = 1;
        for (i, &x) in sound[0].iter().enumerate() {
            if i % 317 == 0 {
                span = [1, 2, 7, 480, 36, 240, 3][(i / 317) % 7];
            }
            peaks.set_span(span);
            seen.push(x.abs());
            let want = seen[seen.len().saturating_sub(span)..].iter().fold(0.0f32, |a, &b| a.max(b));
            assert_eq!(peaks.tick(x.abs()), want, "sample {i}, span {span}");
        }
    }

    #[test]
    fn shape_changes_while_playing_end_where_a_fresh_eq_would() {
        use crate::graph::{Graph, BLOCK};
        use crate::session::Target;

        let song = |kind: &str, slope: &str| format!(r#"{{"bpm":120,"tracks":{{"A":{{"fx":[{{"fx":"paw:eq","id":"e","auto_level":false,"params":{{"bands":[{{"id":"a","type":"{kind}","slope":"{slope}","hz":700,"db":6,"q":1}},{{"id":"b","hz":3000,"db":-4}}]}}}}]}}}}}}"#);
        let sound = noise(BLOCK, 1, -12.0);
        let play = |g: &mut Graph| {
            let mut out = Vec::new();
            for _ in 0..48000 / BLOCK {
                for c in 0..2 {
                    g.ext[0][c * BLOCK..(c + 1) * BLOCK].copy_from_slice(&sound[c][..BLOCK]);
                }
                g.run();
                let node = g.outputs.iter().find(|o| o.name == "A").unwrap().node;
                out.extend_from_slice(&g.bufs[node]);
            }
            out
        };
        // (type, its number, steepness, its number), changed one after another.
        let steps = [("highpass", 7.0, "12", 1.0), ("highpass", 7.0, "48", 7.0), ("band_shelf", 5.0, "48", 7.0), ("bell", 0.0, "48", 7.0), ("lowpass", 8.0, "6", 0.0), ("lowpass", 8.0, "36", 5.0)];
        let mut used = build(&song("bell", "12")).unwrap();
        play(&mut used);
        let node = used.tool_names()[0].0;
        for (kind, number, slope, step) in steps {
            used.set(node, Target::Item(0, 0, super::TYPE), number);
            used.set(node, Target::Item(0, 0, super::SLOPE), step);
            play(&mut used);
            let heard = play(&mut used);
            let mut fresh = build(&song(kind, slope)).unwrap();
            play(&mut fresh);
            play(&mut fresh);
            let want = play(&mut fresh);
            let worst = heard.iter().zip(&want).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
            assert!(worst < 1e-5, "{kind} {slope}: {worst} from a fresh one");
        }
    }

    #[test]
    fn resting_through_silence_changes_no_sample() {
        use super::rests;

        // Sound, eight seconds of nothing, sound again off the filter blocks.
        let burst = noise(24000, 11, -12.0);
        let x = stereo(432_123, |i| match i {
            0..24000 => (burst[0][i], burst[1][i]),
            408_123.. => (burst[0][i - 408_123], burst[1][i - 408_123]),
            _ => (0.0, 0.0),
        });
        let bands = r#"[{"id":"a","type":"highpass","hz":60,"slope":"24"},{"id":"b","hz":400,"db":-4,"q":2,"channel":"mid"},{"id":"c","hz":2500,"db":2,"moves":true,"range_db":-9,"threshold_db":-40}]"#;
        // A band that rings on long after the sound, and nothing that moves.
        let ringing = r#"[{"id":"a","hz":30,"db":12,"q":4},{"id":"b","hz":400,"db":-4,"channel":"side"}]"#;
        let cases = [("minimum", "", 0, 0, bands), ("linear", "", 0, 0, bands), ("minimum", "bands.b.hz", 400, 900, bands), ("linear", "bands.b.db", -4, 9, bands), ("minimum", "", 0, 0, ringing)];
        for (phase, lane, from, to, bands) in cases {
            // The automation moves while there is nothing to hear.
            let automation = if lane.is_empty() { String::new() } else { format!(r#""automation":{{"fx":[{{"tool":"e","param":"{lane}","points":[[2,{from}],[3,{to}]]}}]}},"#) };
            let song = format!(r#"{{"bpm":120,"tracks":{{"T":{{{automation}"fx":[{{"fx":"paw:eq","id":"e","auto_level":false,"params":{{"phase":"{phase}","bands":{bands}}}}}]}}}}}}"#);
            let run = |refused: bool| {
                rests::REFUSED.set(refused);
                rests::TAKEN.set(0);
                let out = render(&song, &[("T", &x)], x[0].len(), Options::default()).unwrap().post("T").clone();
                (out, rests::TAKEN.get())
            };
            let (awake, _) = run(true);
            let (rested, taken) = run(false);
            assert!(taken > 2000, "{phase} {lane}: rested only {taken} times");
            assert!(awake[0][408_123 + 12000..].iter().any(|v| v.abs() > 0.02), "{phase} {lane}");
            assert!(rested == awake, "{phase} {lane}: a rest changed the sound");
        }
    }

    #[test]
    fn playing_the_eq_allocates_nothing() {
        use crate::graph::BLOCK;
        use crate::graph_tests::allocations;
        use crate::session::Target;

        for phase in ["minimum", "linear"] {
            let shapes = ["bell", "prop_bell", "high_shelf", "band_shelf", "tilt", "low_pair"];
            let mut bands: Vec<String> = (0..24)
                .map(|i| format!(r#"{{"id":"b{i}","hz":{},"db":3,"moves":true,"range_db":-9,"threshold_db":-40,"type":"{}"}}"#, 40 + i * 600, shapes[i % shapes.len()]))
                .collect();
            bands[3] = r#"{"id":"b3","type":"highpass","hz":50,"slope":"48","solo":true}"#.into();
            let song = format!(
                r#"{{"bpm":120,"tracks":{{"A":{{"automation":{{"fx":[{{"tool":"e","param":"bands.b1.hz","points":[[0,100],[6,9000]]}}]}},"fx":[{{"fx":"paw:eq","id":"e","params":{{"phase":"{phase}","bands":[{}]}}}},{{"fx":"paw:strip","id":"s","params":{{"bass_mono_hz":100,"delay_l_ms":3}}}}]}}}}}}"#,
                bands.join(",")
            );
            let mut g = build(&song).unwrap();
            let sound = noise(BLOCK, 1, -12.0);
            let play = |g: &mut crate::graph::Graph| {
                let before = allocations();
                for k in 0..3 * 48000 / BLOCK {
                    let level = if (k / 40) % 2 == 0 { 1.0 } else { 0.01 };
                    for c in 0..2 {
                        for i in 0..BLOCK {
                            g.ext[0][c * BLOCK + i] = sound[c][i] * level;
                        }
                    }
                    g.run();
                }
                allocations() - before
            };
            assert_eq!(play(&mut g), 0, "{phase}: the running estimate allocated");
            g.solve();
            g.seek(0);
            assert_eq!(play(&mut g), 0, "{phase}: replaying allocated");
            let node = g.tool_names()[0].0;
            g.set(node, Target::Top(AMOUNT), 150.0);
            g.set(node, Target::Item(0, 2, super::MOVES), 0.0);
            assert_eq!(play(&mut g), 0, "{phase}: a knob move allocated");
            assert!(g.errors.is_empty(), "{:?}", g.errors);
        }
    }
}
