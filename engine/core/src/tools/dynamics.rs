//! Shared detector, gain computer and ballistics of the dynamics tools.
//!
//! Sources: D. Giannoulis, M. Massberg and J. D. Reiss, "Digital Dynamic Range
//! Compressor Design: A Tutorial and Analysis", JAES 60(6), 2012 (soft knee,
//! log-domain smoothing, feed-forward and feedback); the same authors,
//! "Parameter Automation in a Dynamic Range Compressor", JAES 61(10), 2013
//! (attack and release from the crest factor); A. Simper, "Linear trapezoidal
//! integrated state variable filter", 2013 (key filters).
//!
//! Attack and release are time constants: the time to cover 63.2 % of a step of
//! the gain, in dB for the clean character.

use crate::math::{db_fast, db_to_lin, exp, flush, gain_fast, ln, tan, time_coef, PI};
use crate::tool::{CHUNK, RATE};

/// Longest lookahead, and the shorter delay every instance reserves by default.
pub const LOOK_LONG: usize = 960;
pub const LOOK_SHORT: usize = 96;
/// Window of the average detector: 10 ms.
const RMS_WINDOW: usize = 480;
/// Quiet samples after which nothing of earlier sound is left in any delay or
/// window.
const REST: u32 = 2 * LOOK_LONG as u32 + 4 * RMS_WINDOW as u32;
/// Level of the input, in LUFS, at which a following threshold reads as shown.
pub const FOLLOW_REF: f64 = -18.0;

/// One state variable filter section for one channel.
#[derive(Clone, Copy, Default)]
pub struct Svf {
    a1: f64,
    a2: f64,
    a3: f64,
    k: f64,
    s: [f64; 2],
}

impl Svf {
    pub fn tune(&mut self, hz: f64, q: f64) {
        let g = tan(PI * hz.clamp(5.0, RATE * 0.49) / RATE);
        self.k = 1.0 / q;
        self.a1 = 1.0 / (1.0 + g * (g + self.k));
        self.a2 = g * self.a1;
        self.a3 = g * self.a2;
    }
    pub fn clear(&mut self) {
        self.s = [0.0; 2];
    }
    pub fn q(&self) -> f64 {
        1.0 / self.k
    }
    /// Returns (low pass, band pass, high pass).
    #[inline(always)]
    pub fn tick(&mut self, x: f64) -> (f64, f64, f64) {
        let v3 = x - self.s[1];
        let v1 = self.a1 * self.s[0] + self.a2 * v3;
        let v2 = self.s[1] + self.a2 * self.s[0] + self.a3 * v3;
        self.s[0] = flush(2.0 * v1 - self.s[0]);
        self.s[1] = flush(2.0 * v2 - self.s[1]);
        (v2, v1, x - self.k * v1 - v2)
    }
}

/// The 12 dB per octave high and low pass in front of a detector.
#[derive(Clone, Copy, Default)]
pub struct KeyFilter {
    high: [Svf; 2],
    low: [Svf; 2],
    high_on: bool,
    low_on: bool,
}

/// A high pass at or below this, and a low pass at or above `LP_OFF`, is off.
pub const HP_OFF: f64 = 10.0;
pub const LP_OFF: f64 = 22000.0;

impl KeyFilter {
    pub fn tune(&mut self, hp: f64, lp: f64) {
        self.high_on = hp > HP_OFF * 1.001;
        self.low_on = lp < LP_OFF * 0.999;
        for c in 0..2 {
            self.high[c].tune(hp, core::f64::consts::FRAC_1_SQRT_2);
            self.low[c].tune(lp, core::f64::consts::FRAC_1_SQRT_2);
        }
    }
    pub fn clear(&mut self) {
        for c in 0..2 {
            self.high[c].clear();
            self.low[c].clear();
        }
    }
    pub fn is_on(&self) -> bool {
        self.high_on || self.low_on
    }
    #[inline(always)]
    pub fn tick(&mut self, c: usize, mut x: f64) -> f64 {
        if self.high_on {
            x = self.high[c].tick(x).2;
        }
        if self.low_on {
            x = self.low[c].tick(x).0;
        }
        x
    }
}

/// Peak of the current and the last half wave, so a steady tone reads as its
/// peak and a drop in level is seen within half a period.
#[derive(Clone, Copy, Default)]
pub struct PeakEnv {
    /// Magnitudes as the bits of 32-bit numbers, which order like the numbers.
    now: u32,
    last: u32,
    positive: bool,
    /// Samples in the running piece, and since the last zero crossing.
    age: u32,
    since: u32,
    /// A running piece longer than this has gone without a zero crossing:
    /// twice the last half wave, 1 to 25 ms.
    span: u32,
}

impl PeakEnv {
    /// Written as choices between whole numbers, not as branches: noise
    /// crosses zero every few samples, which a processor cannot foresee.
    #[inline(always)]
    pub fn tick(&mut self, x: f64) -> f64 {
        // Magnitude and side of zero are both read from the 32-bit number.
        let x = x as f32;
        let a = x.to_bits() & 0x7fff_ffff;
        let positive = x >= 0.0;
        let crossed = positive != self.positive;
        let age = self.age + 1;
        // Past 1200 the span no longer grows.
        let since = (self.since + 1).min(1200);
        let span = if crossed { (since * 2).clamp(48, 1200) } else { self.span.max(48) };
        // A new piece at every zero crossing, or without one after the span.
        let broke = crossed | (age > span);
        self.span = span;
        self.since = if crossed { 0 } else { since };
        self.positive = positive;
        self.age = if broke { 0 } else { age };
        self.last = if broke { self.now } else { self.last };
        self.now = if broke | (a > self.now) { a } else { self.now };
        f32::from_bits(self.now.max(self.last)) as f64
    }
}

/// `PeakEnv::tick` for both sides at once, on samples `from..to`: the same
/// steps on the same state, as vector operations, which have no branch to guess
/// wrong and keep half as much in hand. With `joint` only the louder side is
/// written, into the first.
#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn peak_pair(sides: [&mut PeakEnv; 2], x: &[[f64; CHUNK]; 2], from: usize, to: usize, joint: bool, env: &mut [[f32; CHUNK]; 2]) {
    use core::arch::wasm32::*;
    let [l, r] = sides;
    let both = |a: u32, b: u32| u32x4(a, b, 0, 0);
    let (mut now, mut last) = (both(l.now, r.now), both(l.last, r.last));
    let (mut age, mut since, mut span) = (both(l.age, r.age), both(l.since, r.since), both(l.span, r.span));
    // A mask of all ones where the state holds 1.
    let mut positive = i32x4_neg(both(l.positive as u32, r.positive as u32));
    let (one, short, long) = (u32x4_splat(1), u32x4_splat(48), u32x4_splat(1200));
    // Every number here is far under 2^31, so they compare as signed ones,
    // which takes one operation instead of three.
    for i in from..to {
        let v = f32x4_demote_f64x2_zero(f64x2(x[0][i], x[1][i]));
        let a = f32x4_abs(v);
        let above = f32x4_ge(v, f32x4_splat(0.0));
        let crossed = v128_xor(above, positive);
        let older = u32x4_add(age, one);
        let longer = i32x4_min(u32x4_add(since, one), long);
        let grown = i32x4_min(i32x4_max(u32x4_shl(longer, 1), short), long);
        span = v128_bitselect(grown, i32x4_max(span, short), crossed);
        let broke = v128_or(crossed, i32x4_gt(older, span));
        since = v128_andnot(longer, crossed);
        positive = above;
        age = v128_andnot(older, broke);
        last = v128_bitselect(now, last, broke);
        now = v128_bitselect(a, now, v128_or(broke, i32x4_gt(a, now)));
        let peak = i32x4_max(now, last);
        if joint {
            env[0][i] = f32x4_extract_lane::<0>(i32x4_max(peak, i32x4_shuffle::<1, 1, 1, 1>(peak, peak)));
        } else {
            env[0][i] = f32x4_extract_lane::<0>(peak);
            env[1][i] = f32x4_extract_lane::<1>(peak);
        }
    }
    let was = i32x4_neg(positive);
    (l.now, r.now) = (u32x4_extract_lane::<0>(now), u32x4_extract_lane::<1>(now));
    (l.last, r.last) = (u32x4_extract_lane::<0>(last), u32x4_extract_lane::<1>(last));
    (l.age, r.age) = (u32x4_extract_lane::<0>(age), u32x4_extract_lane::<1>(age));
    (l.since, r.since) = (u32x4_extract_lane::<0>(since), u32x4_extract_lane::<1>(since));
    (l.span, r.span) = (u32x4_extract_lane::<0>(span), u32x4_extract_lane::<1>(span));
    (l.positive, r.positive) = (u32x4_extract_lane::<0>(was) != 0, u32x4_extract_lane::<1>(was) != 0);
}

/// The same, one side after the other, for the builds without those operations.
#[cfg(not(target_arch = "wasm32"))]
#[inline(always)]
pub fn peak_pair(sides: [&mut PeakEnv; 2], x: &[[f64; CHUNK]; 2], from: usize, to: usize, joint: bool, env: &mut [[f32; CHUNK]; 2]) {
    let [l, r] = sides;
    for i in from..to {
        let (a, b) = (l.tick(x[0][i]) as f32, r.tick(x[1][i]) as f32);
        if joint {
            env[0][i] = a.max(b);
        } else {
            env[0][i] = a;
            env[1][i] = b;
        }
    }
}

/// Mean square over the last 10 ms.
#[derive(Clone)]
pub struct RmsEnv {
    ring: Vec<f64>,
    at: usize,
    sum: f64,
}

impl RmsEnv {
    pub fn new() -> RmsEnv {
        RmsEnv { ring: vec![0.0; RMS_WINDOW], at: 0, sum: 0.0 }
    }
    pub fn clear(&mut self) {
        self.ring.fill(0.0);
        self.at = 0;
        self.sum = 0.0;
    }
    #[inline(always)]
    pub fn tick(&mut self, x: f64) -> f64 {
        let sq = x * x;
        self.sum += sq - self.ring[self.at];
        self.ring[self.at] = sq;
        self.at += 1;
        if self.at == RMS_WINDOW {
            self.at = 0;
            // A fresh total once per window, so rounding never builds up.
            self.sum = self.ring.iter().sum();
        }
        // The instruction, not the library call: exact on every host.
        (self.sum.max(0.0) / RMS_WINDOW as f64).sqrt()
    }
}

/// Largest value of the last `window` samples (a monotonic queue).
#[derive(Clone)]
pub struct SlideMax {
    values: Vec<(u64, f64)>,
    head: usize,
    len: usize,
    time: u64,
}

impl SlideMax {
    pub fn new() -> SlideMax {
        SlideMax { values: vec![(0, 0.0); (LOOK_LONG + 2).next_power_of_two()], head: 0, len: 0, time: 0 }
    }
    pub fn clear(&mut self) {
        self.head = 0;
        self.len = 0;
        self.time = 0;
    }
    fn copy_from(&mut self, other: &SlideMax) {
        self.values.copy_from_slice(&other.values);
        self.head = other.head;
        self.len = other.len;
        self.time = other.time;
    }
    #[inline(always)]
    pub fn tick(&mut self, x: f64, window: usize) -> f64 {
        let mask = self.values.len() - 1;
        self.time += 1;
        while self.len > 0 && self.values[(self.head + self.len - 1) & mask].1 <= x {
            self.len -= 1;
        }
        self.values[(self.head + self.len) & mask] = (self.time, x);
        self.len += 1;
        while self.values[self.head].0 + window as u64 <= self.time {
            self.head = (self.head + 1) & mask;
            self.len -= 1;
        }
        self.values[self.head].1
    }
}

/// A plain delay of up to `size - 1` samples.
#[derive(Clone)]
pub struct Line {
    buf: Vec<f64>,
    at: usize,
}

impl Line {
    pub fn new(max_delay: usize) -> Line {
        Line { buf: vec![0.0; (max_delay + 1).next_power_of_two()], at: 0 }
    }
    pub fn clear(&mut self) {
        self.buf.fill(0.0);
        self.at = 0;
    }
    fn copy_from(&mut self, other: &Line) {
        self.buf.copy_from_slice(&other.buf);
        self.at = other.at;
    }
    /// `tick` over a piece.
    #[inline]
    pub fn run(&mut self, x: &[f64], delay: usize, y: &mut [f64]) {
        let mask = self.buf.len() - 1;
        let back = self.buf.len() - delay;
        let buf = &mut self.buf[..];
        let mut at = self.at;
        for (y, &x) in y.iter_mut().zip(x) {
            buf[at & mask] = x;
            *y = buf[(at + back) & mask];
            at += 1;
        }
        self.at = at & mask;
    }
    #[inline(always)]
    pub fn tick(&mut self, x: f64, delay: usize) -> f64 {
        let mask = self.buf.len() - 1;
        self.buf[self.at] = x;
        let y = self.buf[(self.at + self.buf.len() - delay) & mask];
        self.at = (self.at + 1) & mask;
        y
    }
}

/// Level in dB of a magnitude, within 0.001 dB from 1e-9 up (the test goes
/// through every mantissa). Only moves of bits and the four operations, so a
/// loop over it runs several samples at once and every host gets the same bits.
#[inline(always)]
pub fn db32(x: f32) -> f32 {
    let x = if x > 1e-9 { x } else { 1e-9 };
    let bits = x.to_bits() as i32;
    // Split into a power of two and a rest between sqrt(1/2) and sqrt(2).
    let e = (bits - 0x3f35_04f3) >> 23;
    let m = f32::from_bits((bits - (e << 23)) as u32);
    let s = (m - 1.0) / (m + 1.0);
    let log2 = e as f32 + s * (2.885_390_1 + s * s * 0.961_796_7);
    6.020_6 * log2
}

/// The gain of a number of dB, within 0.001 dB, in the same way. Exactly 1 at 0.
#[inline(always)]
pub fn gain32(db: f32) -> f32 {
    let x = db * 0.166_096_4;
    let x = if x < -126.0 { -126.0 } else { x };
    let x = if x > 126.0 { 126.0 } else { x };
    // The nearest whole number; the sum is positive, so cutting rounds down.
    let i = (x + 127.5) as i32 - 127;
    let u = (x - i as f32) * core::f32::consts::LN_2;
    let p = 1.0 + u * (1.0 + u * (0.5 + u * (0.166_666_67 + u * 0.041_666_668)));
    p * f32::from_bits(((i + 127) as u32) << 23)
}

/// The static curve: how many dB to take away (negative: add) at `level`.
#[derive(Clone, Copy, Default)]
pub struct Curve {
    pub threshold: f64,
    pub ratio: f64,
    pub knee: f64,
    /// Raise what is under the threshold instead of lowering what is over it.
    pub upward: bool,
    /// Most the gain moves, and most upward mode raises.
    pub range: f64,
    pub up_range: f64,
}

#[inline(always)]
fn kneed(over: f64, knee: f64) -> f64 {
    if 2.0 * over <= -knee {
        0.0
    } else if 2.0 * over >= knee {
        over
    } else {
        let x = over + knee * 0.5;
        x * x / (2.0 * knee)
    }
}

impl Curve {
    #[inline(always)]
    pub fn reduction(&self, level: f64) -> f64 {
        let slope = 1.0 - 1.0 / self.ratio;
        if self.upward {
            -(slope.max(0.0) * kneed(self.threshold - level, self.knee)).min(self.up_range.min(self.range))
        } else {
            (slope * kneed(level - self.threshold, self.knee)).clamp(-self.range, self.range)
        }
    }
}

/// Attack and release from the crest factor of the detector signal.
#[derive(Clone, Copy, Default)]
pub struct Crest {
    peak: f64,
    mean: f64,
}

pub const AUTO_ATTACK_MAX_MS: f64 = 80.0;
pub const AUTO_RELEASE_MAX_MS: f64 = 1000.0;

impl Crest {
    #[inline(always)]
    pub fn tick(&mut self, x: f64, coef: f64) {
        let sq = x * x;
        self.mean = flush(self.mean + coef * (sq - self.mean));
        self.peak = flush(sq.max(self.peak + coef * (sq - self.peak)));
        // `times` reads a mean this small as no signal at all.
        if self.peak < 1e-12 {
            *self = Crest::default();
        }
    }
    fn still(&self) -> bool {
        self.peak == 0.0
    }
    /// (attack, release) in ms.
    pub fn times(&self) -> (f64, f64) {
        let crest = if self.mean > 1e-12 { (self.peak / self.mean).clamp(1.0, 100.0) } else { 2.0 };
        let attack = (2.0 * AUTO_ATTACK_MAX_MS / crest).clamp(0.5, AUTO_ATTACK_MAX_MS);
        let release = (2.0 * AUTO_RELEASE_MAX_MS / crest - attack).clamp(30.0, AUTO_RELEASE_MAX_MS);
        (attack, release)
    }
}

pub fn crest_coef() -> f64 {
    1.0 - exp(-1.0 / (0.2 * RATE))
}

/// How a compressor moves. Clean is the plain log-domain design.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Motion {
    #[default]
    Clean,
    /// Smoothing of the linear gain: more of a hit gets through, faster return.
    PunchLinear,
    /// A short average in front of the detector.
    PunchAverage,
    /// Two attack stages in a row, so the gain starts moving late.
    PunchLate,
    /// The detector hears the compressor's own output.
    WarmFeedback,
    /// A second, slow release under the set one.
    WarmDual,
    /// Both.
    WarmBoth,
}

impl Motion {
    pub fn feedback(self) -> bool {
        matches!(self, Motion::WarmFeedback | Motion::WarmBoth)
    }
    fn dual(self) -> bool {
        matches!(self, Motion::WarmDual | Motion::WarmBoth)
    }
}

/// The version of each character its plain name stands for.
pub const PUNCH: Motion = Motion::PunchLinear;
pub const WARM: Motion = Motion::WarmFeedback;

/// The movements in the order of the Character control's values. Songs keep
/// the value's name or position, so a new one is only ever added at the end.
pub const CHARACTERS: [Motion; 7] =
    [Motion::Clean, PUNCH, WARM, Motion::PunchAverage, Motion::PunchLate, Motion::WarmDual, Motion::WarmBoth];

/// Attack, hold and release of one gain value in dB.
#[derive(Clone, Copy, Default)]
pub struct Ballistics {
    y: f64,
    held: u32,
    first: f64,
    slow: f64,
}

#[derive(Clone, Copy, Default)]
pub struct Times {
    pub attack: f64,
    pub release: f64,
    pub hold: u32,
}

impl Times {
    pub fn new(attack_ms: f64, release_ms: f64, hold_ms: f64) -> Times {
        Times { attack: time_coef(attack_ms, RATE), release: time_coef(release_ms, RATE), hold: crate::math::round(hold_ms * 1e-3 * RATE) as u32 }
    }
}

impl Ballistics {
    pub fn clear(&mut self) {
        *self = Ballistics::default();
    }
    pub fn value(&self) -> f64 {
        self.y
    }
    fn still(&self) -> bool {
        self.y == 0.0 && self.first == 0.0 && self.slow == 0.0
    }
    /// Follows a piece of targets. `rising`: more reduction means the level
    /// rose.
    #[inline(always)]
    pub fn run(&mut self, t: &[f64], rising: bool, times: &Times, motion: Motion, y: &mut [f64]) {
        if motion == Motion::Clean && times.hold == 0 {
            let mut now = self.y;
            // `attack * d` while the gain deepens and `release * d` while it
            // returns, without asking which: half their sum, and half their
            // difference on the size of `d`.
            let mean = 0.5 * (times.attack + times.release);
            let half = 0.5 * (times.attack - times.release);
            let half = if rising { half } else { -half };
            for (y, &t) in y.iter_mut().zip(t) {
                let d = t - now;
                now += mean * d + half * d.abs();
                *y = now;
            }
            // Under 1e-9 dB no 32-bit sample changes; zero lets a tool rest.
            if now.abs() < 1e-9 && t.last() == Some(&0.0) {
                now = 0.0;
            }
            self.y = now;
            self.first = now;
        } else {
            for (y, &t) in y.iter_mut().zip(t) {
                let deeper = if rising { t >= self.y - 1e-9 } else { t <= self.y + 1e-9 };
                *y = self.tick(t, deeper, times, motion);
            }
        }
    }

    /// Moves toward `target`. `deeper` says the gain is moving because the level
    /// rose, which is what attack means.
    #[inline(always)]
    pub fn tick(&mut self, target: f64, deeper: bool, t: &Times, motion: Motion) -> f64 {
        if deeper {
            self.held = 0;
        }
        if !deeper && self.held < t.hold {
            self.held += 1;
            return self.y.max(self.slow);
        }
        let c = if deeper { t.attack } else { t.release };
        match motion {
            Motion::PunchLinear => {
                let g = gain_fast(-self.y);
                let to = gain_fast(-target);
                self.y = -db_fast((g + c * (to - g)).max(1e-9));
            }
            Motion::PunchLate if deeper => {
                self.first += (2.0 * c).min(1.0) * (target - self.first);
                self.y += (2.0 * c).min(1.0) * (self.first - self.y);
            }
            _ => {
                self.y += c * (target - self.y);
                self.first = self.y;
            }
        }
        self.y = flush(self.y);
        // Under 1e-9 dB no 32-bit sample changes; zero lets a silent tool rest.
        if self.y.abs() < 1e-9 && target == 0.0 {
            self.y = 0.0;
            self.first = 0.0;
        }
        if motion.dual() {
            // Builds over 8 attacks, returns over 6 releases.
            let c = if self.y > self.slow { t.attack * 0.125 } else { t.release / 6.0 };
            self.slow = flush(self.slow + c * (self.y - self.slow));
            if self.slow.abs() < 1e-9 && self.y == 0.0 {
                self.slow = 0.0;
            }
            return self.y.max(self.slow);
        }
        self.y
    }
}

/// Everything one compressor is set to, in the units shown.
#[derive(Clone, Copy, Default)]
pub struct Settings {
    pub curve: Curve,
    pub attack_ms: f64,
    pub release_ms: f64,
    pub hold_ms: f64,
    pub auto_attack: bool,
    pub auto_release: bool,
    pub average: bool,
    /// Share of the gain reduction applied, 0 to 2.
    pub amount: f64,
    /// 0: each side on its own; 1: both sides move together.
    pub link: f64,
    pub key_hp: f64,
    pub key_lp: f64,
    pub motion: Motion,
    /// A second compressor behind the first: (curve, attack ms, release ms).
    pub second: Option<(Curve, f64, f64)>,
    /// Samples the gain moves ahead of the sound.
    pub look: usize,
}

struct Side {
    peak: PeakEnv,
    rms: RmsEnv,
    short: f64,
    crest: Crest,
    ahead: SlideMax,
    first: Ballistics,
    second: Ballistics,
    line: Line,
    /// The last detector value, to see whether the side is at rest.
    env: f64,
}

/// A static curve in the form the loop over a piece wants it: one formula for
/// both directions, without branches.
#[derive(Clone, Copy, Default)]
struct Shape {
    threshold: f32,
    /// 1 when the gain moves above the threshold, -1 when below it.
    sign: f32,
    slope: f32,
    half: f32,
    knee: f32,
    bend: f32,
    low: f32,
    high: f32,
}

impl Shape {
    fn new(c: &Curve, feedback: bool) -> Shape {
        let slope = 1.0 - 1.0 / c.ratio;
        let (sign, slope, low, high) = if feedback {
            (1.0, c.ratio - 1.0, f64::MIN, c.range)
        } else if c.upward {
            (-1.0, -slope.max(0.0), -c.up_range.min(c.range), f64::MAX)
        } else {
            (1.0, slope, -c.range, c.range)
        };
        let knee = c.knee as f32;
        Shape {
            threshold: c.threshold as f32,
            sign: sign as f32,
            slope: slope as f32,
            half: knee * 0.5,
            knee,
            bend: if knee > 0.0 { 0.5 / knee } else { 0.0 },
            low: low.max(f32::MIN as f64) as f32,
            high: high.min(f32::MAX as f64) as f32,
        }
    }

    /// The dB to take away at `level`, as `Curve::reduction` gives it.
    #[inline(always)]
    fn at(&self, level: f32) -> f32 {
        let over = self.sign * (level - self.threshold);
        let x = over + self.half;
        let x = if x < 0.0 { 0.0 } else { x };
        let x = if x > self.knee { self.knee } else { x };
        let past = over - self.half;
        let kneed = x * x * self.bend + if past > 0.0 { past } else { 0.0 };
        let y = self.slope * kneed;
        let y = if y < self.low { self.low } else { y };
        if y > self.high { self.high } else { y }
    }
}

/// What holds for a whole piece.
#[derive(Clone, Copy, Default)]
struct Plan {
    curve: Shape,
    second: Option<Shape>,
    fast: Times,
    /// Under this detector value neither stage changes anything, so the level
    /// need not be worked out.
    quiet_under: f64,
    /// A ratio of 1 and nothing else to do: the detector may rest.
    neutral: bool,
    feedback: bool,
    automatic: bool,
    /// Both sides move together.
    one: bool,
    /// Linked sides of a curve that only deepens with level need one level:
    /// that of the louder side.
    louder: bool,
    rising: bool,
    rising2: bool,
}

/// One compressor. The sound it works on is delayed by `reserve` samples by its
/// owner, who gives it a piece of detector signal and gets the gain back.
pub struct Unit {
    s: Settings,
    filter: KeyFilter,
    sides: [Side; 2],
    times: Times,
    times2: Times,
    reserve: usize,
    crest_coef: f64,
    short_coef: f64,
    /// Attack and release in use, in ms (the automatic ones when on).
    pub attack_ms: f64,
    pub release_ms: f64,
    /// The detector signal after its filters, kept while `listens` is set.
    pub heard: [[f64; CHUNK]; 2],
    /// The owner plays what the detector hears.
    pub listens: bool,
    /// What holds for every piece, and the threshold shift it was made for.
    /// Made again when the settings or the automatic times have moved.
    plan: Plan,
    plan_shift: f64,
    /// Both sides are one: only the first is worked.
    joined: bool,
    /// Samples in a row with no detector signal and no gain change.
    quiet: u32,
    /// The automatic times have been set since the last reset.
    timed: bool,
}

impl Unit {
    pub fn new(reserve: usize) -> Unit {
        let side = || Side {
            peak: PeakEnv::default(),
            rms: RmsEnv::new(),
            short: 0.0,
            crest: Crest::default(),
            ahead: SlideMax::new(),
            first: Ballistics::default(),
            second: Ballistics::default(),
            line: Line::new(reserve),
            env: 0.0,
        };
        Unit {
            s: Settings::default(),
            filter: KeyFilter::default(),
            sides: [side(), side()],
            times: Times::default(),
            times2: Times::default(),
            reserve,
            crest_coef: crest_coef(),
            short_coef: time_coef(3.0, RATE),
            attack_ms: 0.0,
            release_ms: 0.0,
            heard: [[0.0; CHUNK]; 2],
            listens: false,
            plan: Plan::default(),
            plan_shift: f64::NAN,
            joined: false,
            quiet: 0,
            timed: false,
        }
    }

    pub fn clear(&mut self) {
        self.filter.clear();
        self.joined = false;
        self.quiet = 0;
        self.timed = false;
        for side in &mut self.sides {
            side.peak = PeakEnv::default();
            side.rms.clear();
            side.short = 0.0;
            side.crest = Crest::default();
            side.ahead.clear();
            side.first.clear();
            side.second.clear();
            side.line.clear();
            side.env = 0.0;
        }
    }

    pub fn set(&mut self, s: Settings) {
        if s.key_hp != self.s.key_hp || s.key_lp != self.s.key_lp {
            self.filter.tune(s.key_hp, s.key_lp);
        }
        self.s = s;
        self.s.look = s.look.min(self.reserve);
        self.attack_ms = s.attack_ms;
        self.release_ms = s.release_ms;
        self.times = Times::new(s.attack_ms, s.release_ms, s.hold_ms);
        if let Some((_, a, r)) = s.second {
            self.times2 = Times::new(a, r, 0.0);
        }
        self.plan_shift = f64::NAN;
    }

    /// (attack, release) in ms: the time a change between rest and the
    /// reduction now held takes to cover 63 % of its dB. Clean takes the set
    /// times. Punch smooths the linear gain, so its times in dB depend on how
    /// deep it goes. Warm hears its own output, which closes a loop around the
    /// attack and quickens it by the ratio, until the loop asks for more than
    /// the range allows.
    pub fn times_taken(&self) -> (f64, f64) {
        let (attack, release) = (self.attack_ms, self.release_ms);
        let curve = &self.s.curve;
        let [a, b] = [0, usize::from(!self.joined)].map(|c| self.sides[c].first.value());
        let y = if b.abs() > a.abs() { b } else { a };
        let left = exp(-1.0);
        if self.s.motion.feedback() && !curve.upward && curve.ratio > 1.0 {
            let (ratio, range) = (curve.ratio, curve.range);
            let goal = y * (1.0 - left);
            // Under this reduction the loop asks for the whole range.
            let edge = (y * ratio - range) / (ratio - 1.0);
            let into = if y < 0.01 || edge <= 0.0 {
                1.0 / ratio
            } else if goal <= edge {
                ln(range / (range - goal))
            } else {
                ln(range / (range - edge)) + ln((y - edge) / (y - goal)) / ratio
            };
            return (attack * into, release);
        }
        if self.s.motion != Motion::PunchLinear || y.abs() < 0.01 {
            return (attack, release);
        }
        let gain = db_to_lin(-y);
        let into = ln((1.0 - gain) / (db_to_lin(-y * (1.0 - left)) - gain));
        let back = ln((1.0 - gain) / (1.0 - db_to_lin(-y * left)));
        // Upward, the sound getting louder takes the raise away again.
        if curve.upward {
            (attack * back, release * into)
        } else {
            (attack * into, release * back)
        }
    }

    /// Call once per piece, before its samples: moves the automatic times.
    /// With `keep` they stay as they are, if they have been set at all: a tool
    /// that keeps them for a piece that starts between two points of the song's
    /// grid does not depend on where the host's blocks cut the pieces.
    pub fn prepare(&mut self, keep: bool) {
        if !self.s.auto_attack && !self.s.auto_release || keep && self.timed {
            return;
        }
        self.timed = true;
        let (a, b) = (self.sides[0].crest, self.sides[1].crest);
        let (attack, release) = if a.peak >= b.peak { a } else { b }.times();
        let attack = if self.s.auto_attack { attack } else { self.attack_ms };
        let release = if self.s.auto_release { release } else { self.release_ms };
        // Silence and steady sound keep the times, so keep their coefficients.
        if attack != self.attack_ms || release != self.release_ms {
            self.attack_ms = attack;
            self.release_ms = release;
            self.times = Times::new(attack, release, self.s.hold_ms);
            self.plan_shift = f64::NAN;
        }
    }

    /// Nothing is left of earlier sound: with a silent detector the gain
    /// stays as it is and the work can be skipped.
    pub fn at_rest(&self) -> bool {
        self.quiet >= REST
    }

    fn plan(&self, shift: f64) -> Plan {
        let s = &self.s;
        let mut curve = s.curve;
        curve.threshold += shift;
        let second = s.second.map(|(mut c, ..)| {
            c.threshold += shift;
            c
        });
        let feedback = s.motion.feedback() && !curve.upward && curve.ratio > 1.0;
        let one = s.link >= 1.0;
        let mut fast = self.times;
        if feedback {
            // The loop gain is the ratio; keep the step stable.
            fast.attack = fast.attack.min(1.0 / curve.ratio);
            fast.release = fast.release.min(1.0 / curve.ratio);
        }
        let rising = curve.ratio >= 1.0;
        let rising2 = second.is_none_or(|c| c.ratio >= 1.0);
        let start = |c: Curve| c.threshold - c.knee * 0.5;
        let neutral = !curve.upward && curve.ratio == 1.0 && second.is_none_or(|c| c.ratio == 1.0);
        let quiet_under = if curve.upward || !rising || !rising2 {
            0.0
        } else {
            gain_fast(second.map_or(start(curve), |c| start(curve).min(start(c))) - 0.001)
        };
        Plan {
            curve: Shape::new(&curve, feedback),
            second: second.map(|c| Shape::new(&c, false)),
            fast,
            quiet_under,
            neutral,
            feedback,
            automatic: s.auto_attack || s.auto_release,
            one,
            louder: one && !curve.upward && rising && rising2,
            rising,
            rising2,
        }
    }

    /// Takes `n` detector samples per side and writes into `gr` the dB to take
    /// from the sound that leaves the owner's delay at each of them. `shift`
    /// moves the thresholds.
    pub fn run(&mut self, det: &[[f64; CHUNK]; 2], n: usize, shift: f64, gr: &mut [[f64; CHUNK]; 2]) {
        let silent = det[0][..n].iter().chain(&det[1][..n]).all(|&v| v == 0.0);
        if silent && self.at_rest() {
            *gr = [[0.0; CHUNK]; 2];
            self.heard = [[0.0; CHUNK]; 2];
            return;
        }
        if !silent {
            self.quiet = 0;
        }
        if shift != self.plan_shift {
            self.plan = self.plan(shift);
            self.plan_shift = shift;
        }
        let (one, feedback, automatic) = (self.plan.one, self.plan.feedback, self.plan.automatic);
        if self.joined && !one {
            // The second side takes over where both were.
            let [a, b] = &mut self.sides;
            b.first = a.first;
            b.second = a.second;
            b.ahead.copy_from(&a.ahead);
            b.line.copy_from(&a.line);
        }
        self.joined = one;
        if feedback {
            // The detector hears the output: one sample at a time.
            for i in 0..n {
                self.piece(det, i, i + 1, gr);
            }
        } else {
            self.piece(det, 0, n, gr);
        }
        if silent {
            // A silent key leaves its filters' tails in `heard`.
            let still = self.sides.iter().all(|s| s.env == 0.0 && s.first.still() && s.second.still() && (!automatic || s.crest.still()))
                && (!self.filter.is_on() || self.heard.iter().all(|h| h[..n].iter().all(|&v| v == 0.0)))
                && gr.iter().all(|g| g[..n].iter().all(|&v| v == 0.0));
            self.quiet = if still { self.quiet.saturating_add(n as u32) } else { 0 };
        }
    }

    /// Works samples `from..to` one stage at a time, which keeps each loop
    /// short and lets the level and curve run several samples side by side.
    #[inline(always)]
    fn piece(&mut self, det: &[[f64; CHUNK]; 2], from: usize, to: usize, gr: &mut [[f64; CHUNK]; 2]) {
        let Unit { s, filter, sides, times2, reserve, crest_coef, short_coef, heard, listens, plan: p, .. } = self;
        let (reserve, crest_coef, short_coef) = (*reserve, *crest_coef, *short_coef);
        // What the detector hears: the key, after its filters if any are on.
        let filtered = filter.is_on();
        if filtered {
            for c in 0..2 {
                for i in from..to {
                    heard[c][i] = filter.tick(c, det[c][i]);
                }
            }
        } else if *listens {
            for c in 0..2 {
                for i in from..to {
                    heard[c][i] = det[c][i];
                }
            }
        }
        let heard: &[[f64; CHUNK]; 2] = if filtered { heard } else { det };
        if p.automatic {
            for c in 0..2 {
                let mut crest = sides[c].crest;
                for &v in &heard[c][from..to] {
                    crest.tick(v, crest_coef);
                }
                sides[c].crest = crest;
            }
        }
        let fed = if p.feedback {
            let back = |c: usize| gain_fast(-sides[if p.one { 0 } else { c }].first.value());
            let mut fed = *heard;
            for c in 0..2 {
                let back = back(c);
                fed[c][from..to].iter_mut().for_each(|v| *v *= back);
            }
            Some(fed)
        } else {
            None
        };
        let x: &[[f64; CHUNK]; 2] = fed.as_ref().unwrap_or(heard);
        // Linked sides of a curve that only deepens with level need one level,
        // that of the louder side, unless each side is smoothed on its own.
        let joint = p.louder && s.motion != Motion::PunchAverage;
        let mut env = [[0.0f32; CHUNK]; 2];
        if p.neutral {
        } else if s.average {
            for c in 0..2 {
                for i in from..to {
                    env[c][i] = sides[c].rms.tick(x[c][i]) as f32;
                }
            }
        } else {
            let [left, right] = sides;
            peak_pair([&mut left.peak, &mut right.peak], x, from, to, joint, &mut env);
        }
        if s.motion == Motion::PunchAverage {
            for c in 0..2 {
                let side = &mut sides[c];
                for v in &mut env[c][from..to] {
                    side.short = flush(side.short + short_coef * (*v as f64 - side.short));
                    *v = side.short as f32;
                }
            }
        }
        if p.louder && !(joint && !s.average) {
            for i in from..to {
                env[0][i] = if env[1][i] > env[0][i] { env[1][i] } else { env[0][i] };
            }
        }
        sides[0].env = env[0][to - 1] as f64;
        sides[1].env = env[if p.louder { 0 } else { 1 }][to - 1] as f64;
        let distinct = if p.louder { 1 } else { 2 };
        let mut level = [[-180.0f32; CHUNK]; 2];
        let mut target = [[0.0f32; CHUNK]; 2];
        for c in 0..distinct {
            let loud = env[c][from..to].iter().fold(false, |m, &v| m | (v as f64 >= p.quiet_under));
            if !p.neutral && loud {
                if to - from == 1 {
                    level[c][from] = db32(env[c][from]);
                    target[c][from] = p.curve.at(level[c][from]);
                } else {
                    // The whole array at once, so the loops have a fixed length.
                    for i in 0..CHUNK {
                        level[c][i] = db32(env[c][i]);
                    }
                    for i in 0..CHUNK {
                        target[c][i] = p.curve.at(level[c][i]);
                    }
                }
            }
        }
        if p.louder {
            level[1] = level[0];
            target[1] = target[0];
        }
        let worked = if p.one { 1 } else { 2 };
        let amount = s.amount;
        // Each side's own targets, moved toward the deeper one by the link.
        let linked = |target: &[[f32; CHUNK]; 2], c: usize| {
            let mut t = [0.0f64; CHUNK];
            // The whole array, so the loop has a fixed length; what lies past
            // the piece is not read.
            for i in 0..CHUNK {
                let joint = if target[1][i] > target[0][i] { target[1][i] } else { target[0][i] } as f64;
                let own = target[c][i] as f64;
                t[i] = if p.one { joint } else { own + s.link * (joint - own) } * amount;
            }
            t
        };
        let mut y = [[0.0f64; CHUNK]; 2];
        for c in 0..worked {
            let mut t = linked(&target, c);
            let side = &mut sides[c];
            if s.look > 0 {
                for v in &mut t[from..to] {
                    *v = side.ahead.tick(*v, s.look + 1);
                }
            }
            side.first.run(&t[from..to], p.rising, &p.fast, s.motion, &mut y[c][from..to]);
        }
        if let Some(curve2) = p.second {
            // The second stage hears what the first one leaves, linked alike.
            let mut t2 = [[0.0f32; CHUNK]; 2];
            for c in 0..2 {
                for i in from..to {
                    let gr1 = if p.feedback { 0.0 } else { y[if p.one { 0 } else { c }][i] as f32 };
                    t2[c][i] = curve2.at(level[c][i] - gr1);
                }
            }
            for c in 0..worked {
                let t = linked(&t2, c);
                let mut more = [0.0f64; CHUNK];
                sides[c].second.run(&t[from..to], p.rising2, times2, Motion::Clean, &mut more[from..to]);
                for i in from..to {
                    y[c][i] += more[i];
                }
            }
        }
        for c in 0..worked {
            sides[c].line.run(&y[c][from..to], reserve - s.look, &mut gr[c][from..to]);
        }
        if p.one {
            let [a, b] = gr;
            b[from..to].copy_from_slice(&a[from..to]);
        }
    }
}

/// The controls every compressor has, alone or as a band. `settings` reads them
/// by position, so a tool's own controls come after them.
pub const SHARED: usize = 24;
pub const MAKEUP: usize = 8;
pub const FOLLOW: usize = 14;

macro_rules! unit_controls {
    ($($extra:expr),* $(,)?) => {
        &[
            Control::linear("threshold_db", "Threshold", "dB", -60.0, 0.0, -18.0, 0.1, "Level above which the sound is turned down; in upward mode, below which it is raised."),
            Control::log("ratio", "Ratio", ":1", 0.5, 100.0, 3.0, 0.01, "dB in for one dB out past the threshold. 1 does nothing, 100 limits, below 1 expands."),
            Control::linear("knee_db", "Knee", "dB", 0.0, 24.0, 6.0, 0.1, "Width of the soft bend around the threshold."),
            Control::log("attack_ms", "Attack", "ms", 0.05, 500.0, 10.0, 0.01, "Time to cover 63 % of a gain change when the level rises."),
            Control::log("release_ms", "Release", "ms", 5.0, 3000.0, 120.0, 0.1, "Time to cover 63 % of a gain change when the level falls."),
            Control::linear("hold_ms", "Hold", "ms", 0.0, 500.0, 0.0, 1.0, "Waits this long before the release starts."),
            Control::switch("auto_attack", "Auto attack", false, "Sets the attack from how spiky the sound is; turn off to use Attack."),
            Control::switch("auto_release", "Auto release", false, "Sets the release from how spiky the sound is; turn off to use Release."),
            Control::linear("makeup_db", "Makeup", "dB", -24.0, 36.0, 0.0, 0.1, "Fixed gain after compression. Auto level takes its place while it is on."),
            Control::choice("mode", "Mode", &["down", "up"], 0, "Down lowers what is loud; up raises what is quiet."),
            Control::linear("range_db", "Range", "dB", 0.0, 60.0, 60.0, 0.1, "Most the gain may change."),
            Control::linear("up_range_db", "Up range", "dB", 0.0, 36.0, 12.0, 0.1, "Most upward mode may raise."),
            Control::choice("detect", "Detect", &["peak", "rms"], 0, "Listen to peaks, or to the average over 10 ms."),
            Control::linear("amount", "Amount", "%", 0.0, 200.0, 100.0, 1.0, "Share of the gain change that is applied; the per track amount of a linked group."),
            Control::switch("follow_input", "Threshold follows", false, "Moves the threshold with the input's loudness, so quiet and loud parts are treated alike. It reads as shown at -18 LUFS. No effect while another track is the key."),
            Control::linear("stereo_link", "Stereo link", "%", 0.0, 100.0, 100.0, 1.0, "100 % moves both sides together."),
            Control::log("key_hp_hz", "Key low cut", "Hz", 10.0, 2000.0, 10.0, 1.0, "The detector ignores what is below. 10 is off."),
            Control::log("key_lp_hz", "Key high cut", "Hz", 200.0, 22000.0, 22000.0, 1.0, "The detector ignores what is above. 22000 is off."),
            Control::choice("character", "Character", &["clean", "punch", "warm", "punch_steady", "punch_late", "warm_hold", "warm_glue"], 0, "How the gain moves. Clean takes the set Attack and Release. Punch lets more of a hit through: at 5 dB of reduction its attack is about 1.2 times the set time, at 19 dB 1.9 times, and its release 0.85 to 0.5 of it. Warm hears its own output, so its attack is about the set time divided by Ratio, often a little longer at high ratios. Punch steady, Punch late grab, Warm hold and Warm glue vary those two. The meters show the times in effect.").fixed().structural()
                .named(&["Clean", "Punch", "Warm", "Punch, steady", "Punch, late grab", "Warm hold", "Warm glue"])
                .heard_as(&["Follows your attack and release exactly.", "Lets more of each hit through.", "Rounds voices and holds them close; drum hits poke through.",
                    "Like Punch, but single spikes move it less.", "Grabs a moment late, so the front of a hit stands out.", "Keeps holding after long loud parts, lets go fast after short hits.", "Warm and Warm hold together: the most stuck together."]),
            Control::switch("second", "Second stage", false, "A second compressor behind the first."),
            Control::linear("second_threshold_db", "Threshold 2", "dB", -60.0, 0.0, -10.0, 0.1, "Threshold of the second compressor, on the level the first one leaves."),
            Control::log("second_ratio", "Ratio 2", ":1", 0.5, 100.0, 10.0, 0.01, "Ratio of the second compressor."),
            Control::log("second_attack_ms", "Attack 2", "ms", 0.05, 500.0, 1.0, 0.01, "Attack of the second compressor."),
            Control::log("second_release_ms", "Release 2", "ms", 5.0, 3000.0, 60.0, 0.1, "Release of the second compressor."),
            $($extra),*
        ]
    };
}
pub(crate) use unit_controls;

/// Settings from the shared controls.
pub fn settings(v: impl Fn(usize) -> f64, look_ms: f64) -> Settings {
    let knee = v(2);
    let curve = |threshold: f64, ratio: f64| Curve { threshold, ratio, knee, upward: v(9) >= 0.5, range: v(10), up_range: v(11) };
    Settings {
        curve: curve(v(0), v(1)),
        attack_ms: v(3),
        release_ms: v(4),
        hold_ms: v(5),
        auto_attack: v(6) >= 0.5,
        auto_release: v(7) >= 0.5,
        average: v(12) >= 0.5,
        amount: v(13) * 0.01,
        link: v(15) * 0.01,
        key_hp: v(16),
        key_lp: v(17),
        motion: CHARACTERS.get(v(18) as usize).copied().unwrap_or_default(),
        second: (v(19) >= 0.5).then(|| (curve(v(20), v(21)), v(22), v(23))),
        look: crate::math::round(look_ms * 1e-3 * RATE) as usize,
    }
}

/// How far a following threshold moves for this input loudness.
pub fn follow_shift(input_lufs: f64, deep: bool) -> f64 {
    // From revision 3 a quiet recording is followed all the way down.
    let (nothing, lowest) = if deep { (crate::auto::NOTHING_BELOW, -82.0) } else { (-69.9, -40.0) };
    if input_lufs <= nothing {
        0.0
    } else {
        (input_lufs - FOLLOW_REF).clamp(lowest, 18.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The worst error in dB of a level function over every mantissa of an
    /// octave and a spread of octaves, and of a gain function over its range.
    fn worst_level(f: impl Fn(f32) -> f32) -> f64 {
        let first = core::f32::consts::FRAC_1_SQRT_2.to_bits();
        let mut worst = 0.0f64;
        for k in 0..1u32 << 23 {
            let x = f32::from_bits(first + k);
            worst = worst.max((f(x) as f64 - 20.0 * (x as f64).log10()).abs());
        }
        for octave in -29..5 {
            for k in 0..4096u32 {
                let x = f32::from_bits(first + k * 2048) * (2.0f32).powi(octave);
                if x >= 1e-9 {
                    worst = worst.max((f(x) as f64 - 20.0 * (x as f64).log10()).abs());
                }
            }
        }
        worst
    }

    fn worst_gain(f: impl Fn(f32) -> f32) -> f64 {
        (-200_000..=60_000).map(|k| k as f32 * 0.001).fold(0.0, |worst: f64, db| worst.max((20.0 * (f(db) as f64).log10() - db as f64).abs()))
    }

    #[test]
    fn the_fast_level_and_gain_are_within_their_bound() {
        let (level, gain) = (worst_level(db32), worst_gain(gain32));
        assert!(level < 0.001 && gain < 0.001, "level {level} dB, gain {gain} dB");
        assert_eq!(gain32(0.0), 1.0);
        // The check can fail: one term less is out by more than the bound.
        assert!(worst_level(|x| 6.0206 * (x.to_bits() as f32 / 8_388_608.0 - 126.95)) > 0.01);
        assert!(worst_gain(|db| gain32(db) * 1.002) > 0.01);
    }

    #[test]
    fn the_loop_curve_is_the_curve() {
        for upward in [false, true] {
            for (ratio, knee, range) in [(1.0, 6.0, 60.0), (4.0, 0.0, 60.0), (100.0, 24.0, 12.0), (0.5, 6.0, 30.0)] {
                let c = Curve { threshold: -24.0, ratio, knee, upward, range, up_range: 9.0 };
                let shape = Shape::new(&c, false);
                for k in 0..1000 {
                    let level = -80.0 + 0.09 * k as f64;
                    let (a, b) = (shape.at(level as f32) as f64, c.reduction(level));
                    assert!((a - b).abs() < 1e-3, "{upward} {ratio} {knee} at {level}: {a} against {b}");
                }
            }
        }
    }
}
