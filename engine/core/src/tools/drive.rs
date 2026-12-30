//! `paw:drive`: saturation and exciter. Four characters, two of them blendable,
//! bias, tone before and after, up to four bands with their own drive, and a
//! mode that keeps the dynamics of the input.
//!
//! The curves run eight times oversampled with antiderivative anti-aliasing
//! (`over.rs`). Bands split with fourth-order Linkwitz-Riley crossovers
//! (Linkwitz, "Active crossover networks for noncoincident drivers", JAES 1976)
//! and all-pass matching, so they add back to a flat response. Filters are the
//! trapezoidal state-variable form (Zavalishin, "The Art of VA Filter Design").

use crate::math::{db_fast, flush, gain_fast, sqrt, tan, time_coef, PI};
use crate::tool::{Auto, Control, Def, Group, Io, Params, Status, Tool, CHUNK, RATE, TURNS};

#[path = "../over.rs"]
pub mod over;

use super::reverb::space::OnePole;
use over::{Curve, Downsampler, Lane, Shaper, Upsampler, F2};

const FACTOR: usize = 8;
/// Delay of going up, shaping and coming down, in samples (`over::latency(8)`).
pub const LATENCY: usize = 66;
/// Delay from the input to the oversampled point, for the level kept alongside.
const ENV_LAG: usize = 23;
const BANDS: usize = 4;
const MOST_DB: f64 = 30.0;
/// A signal peaking here keeps its level at any drive.
const REF: f64 = 0.25;

const DRIVE: usize = 0;
const CHARACTER: usize = 1;
const CHARACTER_B: usize = 2;
const BLEND: usize = 3;
const TUNING: usize = 4;
const BIAS: usize = 5;
const TONE_PRE: usize = 6;
const TONE_POST: usize = 7;
const TONE_HZ: usize = 8;
const KEEP: usize = 9;

const FROM: usize = 0;
const BAND_DRIVE: usize = 1;
const BAND_LEVEL: usize = 2;
const SOLO: usize = 3;

const CHARACTERS: &[&str] = &["soft", "warm", "crisp", "hard"];
const TUNINGS: &[&str] = &["one", "two", "three"];

const CONTROLS: &[Control] = &[
    Control::linear("drive_db", "Drive", "dB", 0.0, MOST_DB, 6.0, 0.1, "How hard the sound is pushed into the curve; 0 changes nothing."),
    Control::choice("character", "Character", CHARACTERS, 0, "Soft is even, warm leans to low and even harmonics, crisp to bright ones, hard has a firm knee.").structural(),
    Control::choice("character_b", "Second character", CHARACTERS, 1, "The character Blend moves towards.").structural(),
    Control::linear("blend", "Blend", "", 0.0, 1.0, 0.0, 0.01, "Mixes from the character to the second one."),
    Control::choice("tuning", "Tuning", TUNINGS, 0, "Which of three tunings of the characters plays; the first is the plainest.").structural()
        .follows("character")
        .named(&["Even", "Darker", "Fuller", "Rich", "Lively", "Grainy", "Bright", "Biting", "Sparkle", "Firm", "Edgy", "Thick"])
        .heard_as(&[
            "Smooth and symmetrical.", "Less fizz at high drive.", "Adds warmth an octave up.",
            "Thick and low-leaning.", "More octave warmth; hits stay sharper.", "Clearly more edge on top.",
            "A clear edge.", "Adds octave bite.", "More fine detail at the top.",
            "A clear ceiling.", "Much more top: aggressive.", "Lopsided and fatter.",
        ]),
    Control::linear("bias", "Bias", "", -1.0, 1.0, 0.0, 0.01, "Shifts the curve off centre, which adds even harmonics."),
    Control::linear("tone_pre_db", "Tone before", "dB", -12.0, 12.0, 0.0, 0.1, "Tilts the sound before the curve, so highs or lows are driven more."),
    Control::linear("tone_post_db", "Tone after", "dB", -12.0, 12.0, 0.0, 0.1, "Tilts the sound after the curve."),
    Control::log("tone_hz", "Tone pivot", "Hz", 100.0, 8000.0, 800.0, 1.0, "The frequency both tone controls turn around."),
    Control::switch("keep_dynamics", "Keep dynamics", false, "Drives quiet and loud moments alike and gives each its level back."),
];

const BAND_CONTROLS: &[Control] = &[
    Control::log("from_hz", "From", "Hz", 20.0, 20000.0, 1000.0, 1.0, "Where this band begins; the lowest band starts at the bottom."),
    Control::linear("drive_db", "Band drive", "dB", -30.0, 30.0, 0.0, 0.1, "Added to Drive for this band; at 0 or below in total the band stays clean."),
    Control::linear("level_db", "Band level", "dB", -24.0, 24.0, 0.0, 0.1, "Level of this band after the curve."),
    Control::switch("solo", "Solo", false, "Plays only the soloed bands."),
];

#[derive(Clone, Copy, PartialEq)]
enum Base {
    /// x / sqrt(1 + x^2)
    Root,
    /// tanh x
    Tanh,
    /// x - x^(p+1) / ((p+1) a^p), flat beyond a = (p+1)/p
    Knee(i32),
    /// A straighter run into a knee without a corner in its slope: the slope is
    /// (1 - (x/a)^p)^2.
    Firm(i32),
}

/// `x^p` for an even `p`.
#[inline(always)]
fn power(x: f64, p: i32) -> f64 {
    let x2 = x * x;
    match p {
        2 => x2,
        4 => x2 * x2,
        6 => x2 * x2 * x2,
        _ => {
            let x4 = x2 * x2;
            x4 * x4
        }
    }
}

/// One character: a curve, how much sooner its negative side bends, and the
/// emphasis around it. The rest is worked out once from those.
#[derive(Clone, Copy)]
struct Voice {
    base: Base,
    low_side: f64,
    inv_low: f64,
    emphasis_db: f64,
    /// For the knee curves: where they reach full level, the power, and the
    /// weights of `u` and `u^2` in the value and in the integral.
    knee: f64,
    inv_knee: f64,
    p: i32,
    value_by: [f64; 2],
    area_by: [f64; 2],
}

const fn voice(base: Base, low_side: f64, emphasis_db: f64) -> Voice {
    let (p, knee, value_by, area_by) = match base {
        Base::Root | Base::Tanh => (2, 1.0, [0.0; 2], [0.0; 2]),
        Base::Knee(p) => {
            let n = p as f64;
            (p, (n + 1.0) / n, [1.0 / (n + 1.0), 0.0], [1.0 / ((n + 1.0) * (n + 2.0)), 0.0])
        }
        Base::Firm(p) => {
            let n = p as f64;
            let knee = 1.0 / (1.0 - 2.0 / (n + 1.0) + 1.0 / (2.0 * n + 1.0));
            (p, knee, [2.0 / (n + 1.0), 1.0 / (2.0 * n + 1.0)], [2.0 / ((n + 1.0) * (n + 2.0)), 1.0 / ((2.0 * n + 1.0) * (2.0 * n + 2.0))])
        }
    };
    Voice { base, low_side, inv_low: 1.0 / low_side, emphasis_db, knee, inv_knee: 1.0 / knee, p, value_by, area_by }
}

/// `ln cosh x`, the area under tanh, and its slope, read from a table of cubic
/// pieces: cheap enough for eight samples per sample, and within 1e-10.
mod soft_log {
    use super::F2;
    use std::sync::OnceLock;

    const PER: f64 = 128.0;
    const END: f64 = 20.0;
    static TABLE: OnceLock<Vec<[f64; 4]>> = OnceLock::new();

    pub fn table() -> &'static [[f64; 4]] {
        TABLE.get_or_init(|| {
            let h = 1.0 / PER;
            let node = |i: usize| {
                let x = i as f64 * h;
                [x + libm::log1p(libm::exp(-2.0 * x)) - core::f64::consts::LN_2, h * libm::tanh(x)]
            };
            (0..(END * PER) as usize)
                .map(|i| {
                    let ([p0, v0], [p1, v1]) = (node(i), node(i + 1));
                    [p0, v0, 3.0 * (p1 - p0) - 2.0 * v0 - v1, 2.0 * (p0 - p1) + v0 + v1]
                })
                .collect()
        })
    }

    #[inline(always)]
    pub fn area(table: &[[f64; 4]], m: f64) -> f64 {
        if m >= END {
            return m - core::f64::consts::LN_2;
        }
        let at = m * PER;
        let i = at as usize;
        let t = at - i as f64;
        let c = &table[i];
        c[0] + t * (c[1] + t * (c[2] + t * c[3]))
    }

    /// `area` of two values at once.
    #[inline(always)]
    pub fn areas(table: &[[f64; 4]], m: F2) -> F2 {
        let (a, b) = (m.a(), m.b());
        if a >= END || b >= END {
            return F2::new(area(table, a), area(table, b));
        }
        let (at_a, at_b) = (a * PER, b * PER);
        let (i, j) = (at_a as usize, at_b as usize);
        let t = F2::new(at_a - i as f64, at_b - j as f64);
        let (p, q) = (&table[i], &table[j]);
        let c = |k: usize| F2::new(p[k], q[k]);
        c(0) + t * (c(1) + t * (c(2) + t * c(3)))
    }

    #[inline(always)]
    pub fn slope(table: &[[f64; 4]], m: f64) -> f64 {
        if m >= END {
            return 1.0;
        }
        let at = m * PER;
        let i = at as usize;
        let t = at - i as f64;
        let c = &table[i];
        PER * (c[1] + t * (2.0 * c[2] + t * 3.0 * c[3]))
    }
}

impl Voice {
    #[inline(always)]
    fn base_value(&self, x: f64) -> f64 {
        match self.base {
            Base::Root => x / (1.0 + x * x).sqrt(),
            Base::Tanh => soft_log::slope(soft_log::table(), x.abs()).copysign(x),
            Base::Knee(_) | Base::Firm(_) => {
                if x.abs() >= self.knee {
                    x.signum()
                } else {
                    let u = power(x * self.inv_knee, self.p);
                    x * (1.0 - u * (self.value_by[0] - u * self.value_by[1]))
                }
            }
        }
    }
    #[inline(always)]
    fn base_integral(&self, x: f64) -> f64 {
        match self.base {
            Base::Root => (1.0 + x * x).sqrt() - 1.0,
            Base::Tanh => soft_log::area(soft_log::table(), x.abs()),
            Base::Knee(_) | Base::Firm(_) => {
                let m = x.abs().min(self.knee);
                let u = power(m * self.inv_knee, self.p);
                m * m * (0.5 - u * (self.area_by[0] - u * self.area_by[1])) + (x.abs() - m)
            }
        }
    }
    /// Anti-aliases two channels, `of` giving the area under the upper side.
    #[inline(always)]
    fn run_by_area(&self, last: F2, xs: &mut [F2], of: impl Fn(F2) -> F2) -> F2 {
        let low = self.low_side;
        let area_at = |x: F2| {
            let side = x.pick(0.0, x, x.times(self.inv_low));
            x.pick(0.0, F2::splat(1.0), F2::splat(low * low)) * of(side.abs())
        };
        let (mut was, mut area) = (last, area_at(last));
        for v in xs {
            let x = *v;
            let d = x - was;
            let next = area_at(x);
            let mut y = (next - area) / d;
            // Too close to divide: the curve itself at the point between.
            if d.abs().any_below(1.000_000_1e-3) {
                let near = |d: f64, x: f64, was: f64, y: f64| if d.abs() > 1e-3 { y } else { self.value((x + was) * 0.5) };
                y = F2::new(near(d.a(), x.a(), was.a(), y.a()), near(d.b(), x.b(), was.b(), y.b()));
            }
            *v = y;
            was = x;
            area = next;
        }
        was
    }
    /// The area under a knee curve's upper side, two samples at once.
    #[inline(always)]
    fn knee_area(&self, size: F2) -> F2 {
        let m = size.min(F2::splat(self.knee));
        let t = m.times(self.inv_knee);
        let t2 = t * t;
        let u = match self.p {
            2 => t2,
            4 => t2 * t2,
            6 => t2 * t2 * t2,
            _ => t2 * t2 * (t2 * t2),
        };
        let bend = F2::splat(0.5) - u * (F2::splat(self.area_by[0]) - u.times(self.area_by[1]));
        m * m * bend + (size - m)
    }
}

const VOICES: [[Voice; 3]; 4] = [
    [voice(Base::Root, 1.0, 0.0), voice(Base::Tanh, 1.0, 0.0), voice(Base::Root, 0.85, 0.0)],
    [voice(Base::Root, 0.65, -2.0), voice(Base::Tanh, 0.6, -3.0), voice(Base::Root, 0.5, -4.0)],
    [voice(Base::Knee(2), 1.0, 4.0), voice(Base::Knee(2), 0.85, 6.0), voice(Base::Firm(4), 1.0, 4.0)],
    [voice(Base::Firm(4), 1.0, 0.0), voice(Base::Firm(6), 1.0, -4.0), voice(Base::Firm(4), 0.8, 0.0)],
];

impl Curve for Voice {
    #[inline(always)]
    fn value(&self, x: f64) -> f64 {
        if x >= 0.0 { self.base_value(x) } else { self.low_side * self.base_value(x * self.inv_low) }
    }
    #[inline(always)]
    fn integral(&self, x: f64) -> f64 {
        if x >= 0.0 { self.base_integral(x) } else { self.low_side * self.low_side * self.base_integral(x * self.inv_low) }
    }
    #[inline(always)]
    fn run(&self, last: F2, xs: &mut [F2]) -> F2 {
        match self.base {
            Base::Root => over::run_root(self.inv_low, last, xs),
            Base::Tanh => {
                let table = soft_log::table();
                self.run_by_area(last, xs, |m| soft_log::areas(table, m))
            }
            Base::Knee(_) | Base::Firm(_) => self.run_by_area(last, xs, |m| self.knee_area(m)),
        }
    }
}

/// Two channels of one filter.
#[derive(Clone, Copy)]
struct Svf {
    s1: F2,
    s2: F2,
}

impl Default for Svf {
    fn default() -> Svf {
        Svf { s1: F2::splat(0.0), s2: F2::splat(0.0) }
    }
}

#[derive(Clone, Copy, Default)]
struct Cross {
    a1: f64,
    a2: f64,
    a3: f64,
}

/// Damping of a second-order Butterworth.
const K: f64 = core::f64::consts::SQRT_2;

impl Cross {
    fn new(hz: f64) -> Cross {
        let g = tan(PI * hz.min(RATE * 0.45) / RATE);
        let a1 = 1.0 / (1.0 + g * (g + K));
        Cross { a1, a2: g * a1, a3: g * g * a1 }
    }
}

impl Svf {
    #[inline(always)]
    fn tick(&mut self, x: F2, c: &Cross) -> (F2, F2) {
        let v3 = x - self.s2;
        let v1 = self.s1.times(c.a1) + v3.times(c.a2);
        let v2 = self.s2 + self.s1.times(c.a2) + v3.times(c.a3);
        self.s1 = (v1.times(2.0) - self.s1).flush();
        self.s2 = (v2.times(2.0) - self.s2).flush();
        (v1, v2)
    }
    #[inline(always)]
    fn low(&mut self, x: F2, c: &Cross) -> F2 {
        self.tick(x, c).1
    }
    #[inline(always)]
    fn high(&mut self, x: F2, c: &Cross) -> F2 {
        let (v1, v2) = self.tick(x, c);
        x - v1.times(K) - v2
    }
    #[inline(always)]
    fn all(&mut self, x: F2, c: &Cross) -> F2 {
        x - self.tick(x, c).0.times(2.0 * K)
    }
}

/// `space::Tilt` on two channels.
#[derive(Clone, Copy)]
struct Tilts {
    s: F2,
}

impl Default for Tilts {
    fn default() -> Tilts {
        Tilts { s: F2::splat(0.0) }
    }
}

impl Tilts {
    #[inline(always)]
    fn run(&mut self, x: F2, db: f64, a: f64) -> F2 {
        let lp = self.s + (x - self.s).times(a);
        self.s = lp.flush();
        if db == 0.0 {
            return x;
        }
        let high = gain_fast(db * 0.5);
        lp / F2::splat(high) + (x - lp).times(high)
    }
    #[inline(always)]
    fn undo(&mut self, x: F2, db: f64, a: f64) -> F2 {
        if db == 0.0 {
            self.s = (self.s + (x - self.s).times(a)).flush();
            return x;
        }
        let high = gain_fast(db * 0.5);
        let k = 1.0 / high - high;
        let y = (x - self.s.times(k * (1.0 - a))) / F2::splat(high + k * a);
        self.s = (self.s + (y - self.s).times(a)).flush();
        y
    }
}

/// Everything the sound passes, both channels side by side.
struct Chan {
    pre: [Tilts; 2],
    post: [Tilts; 2],
    split: Split,
    up: [Upsampler<F2>; BANDS],
    a: [Shaper; BANDS],
    b: [Shaper; BANDS],
    down: Downsampler<F2>,
    dc_in: F2,
    dc_out: F2,
    dry: [[f32; 2]; LATENCY],
}

impl Chan {
    fn new() -> Chan {
        Chan {
            pre: Default::default(),
            post: Default::default(),
            split: Default::default(),
            up: core::array::from_fn(|_| Upsampler::new(FACTOR)),
            a: Default::default(),
            b: Default::default(),
            down: Downsampler::new(FACTOR),
            dc_in: F2::splat(0.0),
            dc_out: F2::splat(0.0),
            dry: [[0.0; 2]; LATENCY],
        }
    }
    fn reset(&mut self) {
        self.pre = Default::default();
        self.post = Default::default();
        self.split = Default::default();
        for u in &mut self.up {
            u.reset();
        }
        self.a = Default::default();
        self.b = Default::default();
        self.down.reset();
        self.dc_in = F2::splat(0.0);
        self.dc_out = F2::splat(0.0);
        self.dry = [[0.0; 2]; LATENCY];
    }
}

/// The level a band is judged against in keep-dynamics mode: held for 10 ms so
/// a steady tone does not ripple it, then falling over 60 ms.
#[derive(Clone, Copy)]
struct Env {
    peak: f64,
    hold: u32,
    past: [f64; ENV_LAG],
    at: usize,
}

impl Env {
    const fn new() -> Env {
        Env { peak: 0.0, hold: 0, past: [0.0; ENV_LAG], at: 0 }
    }
    /// Returns the level now and as it was `ENV_LAG` samples ago.
    #[inline]
    fn tick(&mut self, x: f64, fall: f64) -> (f64, f64) {
        if x >= self.peak {
            self.peak = x;
            self.hold = 480;
        } else if self.hold > 0 {
            self.hold -= 1;
        } else {
            self.peak = flush(self.peak + fall * (x - self.peak));
        }
        let level = self.peak.max(1e-4);
        let old = core::mem::replace(&mut self.past[self.at], level);
        self.at = if self.at == ENV_LAG - 1 { 0 } else { self.at + 1 };
        (level, if old > 0.0 { old } else { level })
    }
}

/// Small-signal to output gain of a voice, cached for the last drive and bias.
#[derive(Clone, Copy)]
struct Scale {
    gain: f64,
    bias: f64,
    norm: f64,
    centre: f64,
}

impl Scale {
    const fn new() -> Scale {
        Scale { gain: -1.0, bias: 0.0, norm: 1.0, centre: 0.0 }
    }
    #[inline(always)]
    fn set(&mut self, voice: &Voice, gain: f64, bias: f64) {
        if gain != self.gain || bias != self.bias {
            self.gain = gain;
            self.bias = bias;
            self.centre = voice.value(bias);
            let span = voice.value(gain * REF + bias) - voice.value(-gain * REF + bias);
            self.norm = 2.0 * REF / span.max(1e-9);
        }
    }
}

const _: () = assert!(LATENCY > ENV_LAG);

/// What one sample is made with.
#[derive(Clone, Copy)]
struct Now {
    blend: f64,
    bias: f64,
    pre: f64,
    post: f64,
    emphasis: f64,
    amount: f64,
    gain: [f64; BANDS],
    mix: [f64; BANDS],
    level: [f64; BANDS],
}

/// Silent input for this long leaves every filter at rest, so nothing is worked
/// out until sound returns.
const SETTLE: u32 = 4 * RATE as u32;

/// The split's filters for one signal: the splits and the matching all passes.
#[derive(Clone, Copy, Default)]
struct Split {
    split: [[Svf; 4]; BANDS - 1],
    align: [[Svf; BANDS - 1]; BANDS],
}

impl Split {
    /// The first `bands` of `rest`, which add up to it turned in phase only.
    #[inline(always)]
    fn run(&mut self, cross: &[Cross; BANDS - 1], bands: usize, mut rest: F2) -> [F2; BANDS] {
        let mut split = [F2::splat(0.0); BANDS];
        for x in 0..bands.saturating_sub(1) {
            let cross = cross[x];
            let f = &mut self.split[x];
            let once = f[0].low(rest, &cross);
            let low = f[1].low(once, &cross);
            let once = f[2].high(rest, &cross);
            rest = f[3].high(once, &cross);
            split[x] = low;
        }
        split[bands - 1] = rest;
        // Lower bands pass the all-pass of every higher crossover.
        for b in 0..bands {
            for x in (b + 1)..bands.saturating_sub(1) {
                split[b] = self.align[b][x].all(split[b], &cross[x]);
            }
        }
        split
    }
}

struct Drive {
    /// Version 2: with several bands the split always runs, so a control that
    /// leaves rest does not fade to a sound with another phase.
    always: bool,
    /// How far the processed sound replaced the input at each sample of the piece.
    ran: [f64; CHUNK],
    /// See `Tool::unchanged`.
    turns: [Split; TURNS],
    voices: [Voice; 2],
    bands: usize,
    /// Item index of each band, lowest first.
    order: [usize; BANDS],
    cross: [Cross; BANDS - 1],
    tilt: f64,
    chan: Chan,
    /// Silent samples in a row.
    quiet: u32,
    /// The curves have to be put where the bias holds them.
    cold: bool,
    env: [Env; BANDS],
    scale: [[Scale; 2]; BANDS],
    dry_at: usize,
    added: f64,
    had: f64,
}

impl Tool for Drive {
    fn latency(&self) -> usize {
        LATENCY
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover) {
            return;
        }
        self.chan.reset();
        self.quiet = 0;
        self.cold = true;
        self.env = [Env::new(); BANDS];
        self.scale = [[Scale::new(); 2]; BANDS];
        self.dry_at = 0;
        self.added = 0.0;
        self.had = 0.0;
        self.ran = [0.0; CHUNK];
        self.turns = Default::default();
    }
    fn settled(&self) -> bool {
        // A tool that never falls quiet is never settled.
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Hiss) {
            return false;
        }
        // `cold` after that long means `process` has put the meter to rest.
        self.quiet >= SETTLE && self.cold
    }
    fn update(&mut self, p: &Params) {
        self.tilt = OnePole::coef(p.get(TONE_HZ));
        if p.count(0) > 0 {
            let n = self.bands;
            for (i, o) in self.order.iter_mut().enumerate() {
                *o = i;
            }
            // Insertion sort by start frequency; at most four.
            for i in 1..n {
                let mut j = i;
                while j > 0 && p.item(0, self.order[j - 1], FROM) > p.item(0, self.order[j], FROM) {
                    self.order.swap(j - 1, j);
                    j -= 1;
                }
            }
            for c in 0..n.saturating_sub(1) {
                self.cross[c] = Cross::new(p.item(0, self.order[c + 1], FROM));
            }
        }
    }
    fn unchanged(&mut self, slot: usize, piece: &mut [[f32; CHUNK]; 2], n: usize) -> bool {
        if self.bands < 2 {
            return false;
        }
        for i in 0..n {
            let x = [piece[0][i] as f64, piece[1][i] as f64];
            let split = self.turns[slot].run(&self.cross, self.bands, F2::new(x[0], x[1]));
            let mut sum = F2::splat(0.0);
            for band in &split[..self.bands] {
                sum = sum + *band;
            }
            for (c, v) in [sum.a(), sum.b()].into_iter().enumerate() {
                piece[c][i] = (x[c] + self.ran[i] * (v - x[c])) as f32;
            }
        }
        true
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let p = io.params;
        if self.quiet >= SETTLE && io.left.iter().chain(io.right.iter()).all(|&v| v == 0.0) {
            self.added = 0.0;
            self.had = 0.0;
            self.cold = true;
            io.meters[0] = -120.0;
            #[cfg(test)]
            super::reverb::space::planted::spoil(io);
            return;
        }
        if core::mem::replace(&mut self.cold, false) {
            let rest = F2::splat(p.was(BIAS) * 1.5);
            for shape in self.chan.a.iter_mut().chain(self.chan.b.iter_mut()) {
                shape.skip(rest);
            }
        }
        let bands = self.bands;
        let grouped = p.count(0) > 0;
        let keep = p.get(KEEP) >= 0.5;
        let fall = time_coef(60.0, RATE);
        let soloing = grouped && (0..bands).any(|b| p.item(0, self.order[b], SOLO) >= 0.5);
        let apart = self.always && bands > 1;
        let smooth_added = time_coef(300.0, RATE);
        // Settings are worked out per sample only while something is moving.
        let moving = (DRIVE..=TONE_POST).any(|c| p.was(c) != p.get(c))
            || (grouped && (0..bands).any(|b| [BAND_DRIVE, BAND_LEVEL].iter().any(|&c| p.item_was(0, b, c) != p.item(0, b, c))));
        let settings = |i: usize| {
            let along = (i + 1) as f64 / n as f64;
            let ramp = |was: f64, now: f64| was + (now - was) * along;
            let top = |c: usize| ramp(p.was(c), p.get(c));
            let drive = top(DRIVE);
            let blend = top(BLEND);
            let emphasis = self.voices[0].emphasis_db + blend * (self.voices[1].emphasis_db - self.voices[0].emphasis_db);
            let (pre, post) = (top(TONE_PRE), top(TONE_POST));
            // How far the processed sound replaces the plain delayed input: any
            // setting that changes something brings it fully in.
            let mut now = Now { blend, bias: top(BIAS) * 1.5, pre, post, emphasis, amount: ((pre.abs().max(post.abs())) * 2.0).min(1.0), gain: [1.0; BANDS], mix: [0.0; BANDS], level: [1.0; BANDS] };
            for b in 0..bands {
                let (offset, level_db, solo) = if grouped {
                    let k = self.order[b];
                    (
                        ramp(p.item_was(0, k, BAND_DRIVE), p.item(0, k, BAND_DRIVE)),
                        ramp(p.item_was(0, k, BAND_LEVEL), p.item(0, k, BAND_LEVEL)),
                        p.item(0, k, SOLO) >= 0.5,
                    )
                } else {
                    (0.0, 0.0, false)
                };
                let db = (drive + offset).clamp(0.0, MOST_DB);
                now.gain[b] = gain_fast(db);
                now.mix[b] = db.min(1.0);
                now.level[b] = if soloing && !solo { 0.0 } else { gain_fast(level_db) };
                now.amount = now.amount.max(now.mix[b]).max((level_db.abs() * 2.0).min(1.0));
                if soloing || apart {
                    now.amount = 1.0;
                }
            }
            now
        };
        let mut now = settings(n - 1);
        for i in 0..n {
            if moving {
                now = settings(i);
            }
            let Now { blend, bias, pre, post, emphasis, amount, ref gain, ref mix, ref level } = now;
            // The second character is left out while Blend is at the first.
            let both = blend > 0.0;

            self.ran[i] = amount;
            // Tone, then the split into bands.
            let input = [io.left[i], io.right[i]];
            self.quiet = if input == [0.0; 2] { self.quiet.saturating_add(1) } else { 0 };
            let ch = &mut self.chan;
            let x = ch.pre[0].run(F2::new(input[0] as f64, input[1] as f64), emphasis, self.tilt);
            let rest = ch.pre[1].run(x, pre, self.tilt);
            let split = ch.split.run(&self.cross, bands, rest);

            let mut sum = [F2::splat(0.0); over::MAX];
            for b in 0..bands {
                // The level is only followed while it is used.
                let (into, back) = if keep {
                    let (now, then) = self.env[b].tick(split[b].a().abs().max(split[b].b().abs()), fall);
                    (0.5 / now, then / 0.5)
                } else {
                    (1.0, 1.0)
                };
                let mut up = [F2::splat(0.0); over::MAX];
                ch.up[b].tick(split[b].times(into), &mut up);
                let mut first = [F2::splat(0.0); FACTOR];
                for (x, u) in first.iter_mut().zip(&up) {
                    *x = u.times(gain[b]) + F2::splat(bias);
                }
                // A band that is not driven passes clean; its curves only follow.
                if mix[b] <= 0.0 {
                    ch.a[b].skip(first[FACTOR - 1]);
                    ch.b[b].skip(first[FACTOR - 1]);
                    for j in 0..FACTOR {
                        sum[j] = sum[j] + up[j].times(back).times(level[b]);
                    }
                    continue;
                }
                for (v, voice) in self.voices.iter().enumerate() {
                    self.scale[b][v].set(voice, gain[b], bias);
                }
                let scale = self.scale[b];
                let mut second = [F2::splat(0.0); FACTOR];
                if both {
                    for (to, from) in second.iter_mut().zip(&first) {
                        *to = *from;
                    }
                    ch.b[b].run(&self.voices[1], &mut second);
                } else {
                    ch.b[b].skip(first[FACTOR - 1]);
                }
                ch.a[b].run(&self.voices[0], &mut first);
                for j in 0..FACTOR {
                    let mut shaped = (first[j] - F2::splat(scale[0].centre)).times(scale[0].norm);
                    if both {
                        shaped = shaped + ((second[j] - F2::splat(scale[1].centre)).times(scale[1].norm) - shaped).times(blend);
                    }
                    sum[j] = sum[j] + (up[j] + (shaped - up[j]).times(mix[b])).times(back).times(level[b]);
                }
            }

            let y = ch.down.tick(&mut sum);
            let y = ch.post[0].undo(y, emphasis, self.tilt);
            let y = ch.post[1].run(y, post, self.tilt);
            // Bias and uneven curves add a standing offset; take it out below 3 Hz.
            let out = y - ch.dc_in + ch.dc_out.times(0.999_607_3);
            ch.dc_in = y.flush();
            ch.dc_out = out.flush();
            let dry = core::mem::replace(&mut ch.dry[self.dry_at], input);
            let out = [out.a(), out.b()];
            let mut mixed = dry;
            let mut change = 0.0;
            let mut was = 0.0;
            for c in 0..2 {
                let d = dry[c] as f64;
                if amount > 0.0 {
                    mixed[c] = (d + amount * (out[c] - d)) as f32;
                }
                change += (mixed[c] as f64 - d) * (mixed[c] as f64 - d);
                was += d * d;
            }
            (io.left[i], io.right[i]) = (mixed[0], mixed[1]);
            self.dry_at = if self.dry_at == LATENCY - 1 { 0 } else { self.dry_at + 1 };
            self.added = flush(self.added + smooth_added * (change - self.added));
            self.had = flush(self.had + smooth_added * (was - self.had));
        }
        io.meters[0] = if self.had > 1e-12 { (db_fast(sqrt(self.added / self.had).max(1e-6))) as f32 } else { -120.0 };
        #[cfg(test)]
        super::reverb::space::planted::spoil(io);
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    build(params, false)
}

fn make_2(params: &Params) -> Box<dyn Tool> {
    build(params, true)
}

fn build(params: &Params, always: bool) -> Box<dyn Tool> {
    let tuning = params.get(TUNING) as usize;
    let voices = [VOICES[params.get(CHARACTER) as usize][tuning], VOICES[params.get(CHARACTER_B) as usize][tuning]];
    let mut t = Drive {
        always,
        ran: [0.0; CHUNK],
        turns: Default::default(),
        voices,
        bands: params.count(0).clamp(1, BANDS),
        order: [0, 1, 2, 3],
        cross: Default::default(),
        tilt: 0.0,
        chan: Chan::new(),
        quiet: 0,
        cold: true,
        env: [Env::new(); BANDS],
        scale: [[Scale::new(); 2]; BANDS],
        dry_at: 0,
        added: 0.0,
        had: 0.0,
    };
    if t.voices.iter().any(|v| v.base == Base::Tanh) {
        soft_log::table();
    }
    t.update(params);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:drive",
    version: 1,
    label: "Saturation",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[Group { name: "bands", label: "Bands", max: BANDS, controls: BAND_CONTROLS, keyed: false }],
    key: false,
    meters: &["added_db"],
    auto: Auto::LEVEL,
    make,
}, Def {
    kind: "paw:drive",
    version: 2,
    label: "Saturation",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[Group { name: "bands", label: "Bands", max: BANDS, controls: BAND_CONTROLS, keyed: false }],
    key: false,
    meters: &["added_db"],
    auto: Auto::LEVEL,
    make: make_2,
}];

#[cfg(test)]
mod tests {
    use super::super::reverb::space::planted::{self, plant, Fault};
    use super::*;
    use crate::testkit::*;

    const KIND: &str = "paw:drive";
    const NEUTRAL: &str = r#"{"drive_db":0}"#;
    const BUSY: &str = r#"{"drive_db":18,"character":"warm","character_b":"hard","blend":0.5,"bias":0.4,"tone_pre_db":4,"keep_dynamics":true,"bands":[{"id":"low","from_hz":20},{"id":"high","from_hz":2000,"drive_db":6}]}"#;

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        plant(Fault::None);
        check_bypass(KIND, BUSY).unwrap();
        let x = noise(9600, 1, -6.0);
        let run = render(&one_tool(KIND, BUSY, "", false), &[("T", &x)], 9600, Options::default()).unwrap();
        assert!(max_difference(run.post("T"), &x).0 > 0.01);

        check_neutral(KIND, NEUTRAL).unwrap();
        plant(Fault::Uneven);
        check_neutral(KIND, NEUTRAL).unwrap_err();

        plant(Fault::None);
        check_delay(KIND, NEUTRAL).unwrap();
        plant(Fault::Late);
        check_delay(KIND, NEUTRAL).unwrap_err();

        plant(Fault::None);
        check_start_position(KIND, BUSY).unwrap();
        plant(Fault::Leftover);
        check_start_position(KIND, BUSY).unwrap_err();

        // The filter that takes out a standing offset needs a few seconds to reach zero.
        plant(Fault::None);
        check_bad_input(KIND, BUSY, 336_000).unwrap();
        plant(Fault::Hiss);
        check_bad_input(KIND, BUSY, 336_000).unwrap_err();

        for (control, from, to) in [("drive_db", 0.0, 30.0), ("blend", 0.0, 1.0), ("bias", -1.0, 1.0), ("tone_pre_db", -12.0, 12.0), ("tone_post_db", -12.0, 12.0), ("keep_dynamics", 0.0, 1.0), ("mix", 0.0, 1.0)] {
            plant(Fault::None);
            check_sweep(KIND, r#"{"drive_db":12}"#, control, from, to).unwrap_or_else(|e| panic!("{control}: {e}"));
        }
        plant(Fault::Stepped(DRIVE, 12.0));
        check_sweep(KIND, r#"{"drive_db":0}"#, "drive_db", 0.0, 30.0).unwrap_err();
        plant(Fault::None);
    }

    #[test]
    fn playing_asks_for_no_memory() {
        plant(Fault::None);
        planted::check_allocations(&DEFS[0], BUSY).unwrap();
        plant(Fault::Allocates);
        let found = planted::check_allocations(&DEFS[0], BUSY).unwrap_err();
        assert!(found.starts_with("playing"), "{found}");
        plant(Fault::None);
    }

    #[test]
    fn the_piece_length_never_changes_the_sound() {
        let def = &DEFS[0];
        let params = planted::params(def, &[("drive_db", 20.0), ("character", 1.0), ("blend", 0.3), ("keep_dynamics", 1.0)], &[&[("from_hz", 20.0)], &[("from_hz", 500.0)], &[("from_hz", 2000.0)], &[("from_hz", 8000.0)]]);
        planted::check_pieces(&mut || (def.make)(&params), &params).unwrap();
        planted::check_pieces(&mut || Box::new(planted::PerCall(0)), &params).unwrap_err();
    }

    #[test]
    fn resting_on_silence_changes_nothing() {
        plant(Fault::None);
        let def = &DEFS[0];
        let params = planted::params(def, &[("drive_db", 20.0), ("bias", 0.4), ("tone_post_db", 6.0), ("keep_dynamics", 1.0)], &[]);
        planted::check_rest(&mut || (def.make)(&params), &params, 400000).unwrap();
        let found = planted::check_rest(&mut || Box::new(planted::Eager((def.make)(&params))), &params, 400000).unwrap_err();
        assert!(found.starts_with("resting changes"), "{found}");
    }
}
