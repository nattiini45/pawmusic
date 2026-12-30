//! What the creative effects share: cheap deterministic sine and tangent, LFO
//! shapes locked to the song position, seeded random values and band-limited
//! oscillator steps.
//!
//! Random values are the SplitMix64 finaliser (Steele, Lea and Flood, "Fast
//! splittable pseudorandom number generators", OOPSLA 2014) of a seed and a
//! position, so the same place in the song always gets the same value. The
//! oscillator corners are polynomial band-limited steps (Välimäki and
//! Huovilainen, "Antialiasing oscillators in subtractive synthesis", IEEE
//! Signal Processing Magazine, 2007).

use crate::tool::{CHUNK, RATE};

/// Note values for slow movement, shortest first, with their quarter notes.
pub const NOTES: &[&str] = &["1/32", "1/16", "1/8t", "1/8", "1/4t", "1/8d", "1/4", "1/4d", "1/2", "1/1", "2/1", "4/1", "8/1"];
pub const NOTE_QUARTERS: &[f64] = &[0.125, 0.25, 1.0 / 3.0, 0.5, 2.0 / 3.0, 0.75, 1.0, 1.5, 2.0, 4.0, 8.0, 16.0, 32.0];
pub const SHAPES: &[&str] = &["sine", "triangle", "square", "saw_up", "saw_down"];

/// Sound far below anything audible becomes exact silence, so a tail ends.
#[inline(always)]
pub fn hush(x: f64) -> f64 {
    if x.abs() < 1e-18 { 0.0 } else { x }
}

/// `x` without its whole part, in 0..1.
#[inline(always)]
pub fn frac(x: f64) -> f64 {
    x - x.floor()
}

/// The sine of `cycles` whole turns, from + - * / only.
#[inline(always)]
pub fn sine(cycles: f64) -> f64 {
    let x = cycles - (cycles + 0.5).floor();
    let x = if x > 0.25 {
        0.5 - x
    } else if x < -0.25 {
        -0.5 - x
    } else {
        x
    };
    let t = x * core::f64::consts::TAU;
    let s = t * t;
    t * (1.0 + s * (-1.0 / 6.0 + s * (1.0 / 120.0 + s * (-1.0 / 5040.0 + s * (1.0 / 362880.0 - s / 39916800.0)))))
}

/// `tan(pi * hz / rate)`, the warping of a filter at `hz`.
#[inline(always)]
pub fn warp(hz: f64, rate: f64) -> f64 {
    let x = (hz / rate).clamp(1e-5, 0.49) * 0.5;
    sine(x) / sine(x + 0.25)
}

/// A soft curve close to tanh that reaches 1 flat at 3.
#[inline(always)]
pub fn soft(x: f64) -> f64 {
    let x = x.clamp(-3.0, 3.0);
    x * (27.0 + x * x) / (27.0 + 9.0 * x * x)
}

/// An LFO between -1 and 1. `edge` is how much of a cycle a step of the square
/// and saw shapes takes, so they never click.
#[inline(always)]
pub fn shape(kind: usize, phase: f64, edge: f64) -> f64 {
    let t = frac(phase);
    // A raised-cosine move from -1 to 1 as `u` goes from 0 to 1.
    let step = |u: f64| sine(u * 0.5 - 0.25);
    let edge = edge.clamp(1e-4, 0.25);
    match kind {
        0 => sine(t),
        1 => {
            let u = frac(t + 0.25);
            1.0 - 4.0 * (u - 0.5).abs()
        }
        2 => {
            if t < edge {
                step(t / edge)
            } else if t < 0.5 {
                1.0
            } else if t < 0.5 + edge {
                -step((t - 0.5) / edge)
            } else {
                -1.0
            }
        }
        _ => {
            let up = if t < 1.0 - edge { 2.0 * t / (1.0 - edge) - 1.0 } else { -step((t - (1.0 - edge)) / edge) };
            if kind == 3 { up } else { -up }
        }
    }
}

/// A phase that follows the song position. A new speed keeps the phase where it
/// was; a reset puts it back on the song's own grid, so a jump and a straight
/// run agree.
#[derive(Clone, Copy, Default)]
pub struct Clock {
    period: f64,
    offset: f64,
}

impl Clock {
    pub fn reset(&mut self) {
        *self = Clock::default();
    }
    /// `period` is one cycle in samples; `frame` the position it applies from.
    pub fn set(&mut self, period: f64, frame: i64) {
        if self.period != 0.0 && period != self.period {
            let at = frame as f64;
            self.offset += at / self.period - at / period;
        }
        self.period = period;
    }
    #[inline(always)]
    pub fn phase(&self, frame: i64) -> f64 {
        frame as f64 / self.period + self.offset
    }
    pub fn period(&self) -> f64 {
        self.period
    }
    /// A fake for the start-position check: a movement that runs on by itself.
    #[cfg(test)]
    pub fn nudge(&mut self) {
        self.offset += 0.3;
    }
}

/// Values of something slow at the two ends of the 16-sample grid cell of a
/// piece, so it is the same however the sound is sliced.
#[inline(always)]
pub fn cell(frame: i64) -> (i64, f64) {
    let start = frame - frame.rem_euclid(CHUNK as i64);
    (start, (frame - start) as f64)
}

/// Where sample `i` of a piece sits between the ends of its cell, 0..1.
#[inline(always)]
pub fn along(into: f64, i: usize) -> f64 {
    (into + i as f64) / CHUNK as f64
}

#[inline(always)]
pub fn hash(seed: u64, n: i64) -> u64 {
    let mut z = (n as u64).wrapping_add(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15)).wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// A repeatable value in 0..1.
#[inline(always)]
pub fn unit(seed: u64, n: i64) -> f64 {
    (hash(seed, n) >> 11) as f64 * (1.0 / 9_007_199_254_740_992.0)
}

/// A repeatable value in -1..1.
#[inline(always)]
pub fn noise(seed: u64, n: i64) -> f64 {
    unit(seed, n) * 2.0 - 1.0
}

/// A smooth random movement in about -1..1 with one new target per whole step
/// of `phase` (Catmull and Rom, "A class of local interpolating splines", 1974).
pub fn drift(seed: u64, phase: f64) -> f64 {
    let i = phase.floor();
    let t = phase - i;
    let i = i as i64;
    let [a, b, c, d] = [noise(seed, i - 1), noise(seed, i), noise(seed, i + 1), noise(seed, i + 2)];
    b + 0.5 * t * (c - a + t * (2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a)))
}

/// The correction around a step of an oscillator at phase `t` with step `dt`.
#[inline(always)]
pub fn blep(t: f64, dt: f64) -> f64 {
    if t < dt {
        let x = t / dt;
        x + x - x * x - 1.0
    } else if t > 1.0 - dt {
        let x = (t - 1.0) / dt;
        x * x + x + x + 1.0
    } else {
        0.0
    }
}

/// A band-limited saw at phase `t` (0..1) rising by `dt` per sample.
#[inline(always)]
pub fn saw(t: f64, dt: f64) -> f64 {
    2.0 * t - 1.0 - blep(t, dt)
}

/// A band-limited pulse of the given width.
#[inline(always)]
pub fn pulse(t: f64, dt: f64, width: f64) -> f64 {
    let naive = if t < width { 1.0 } else { -1.0 };
    naive + blep(t, dt) - blep(frac(t + 1.0 - width), dt)
}

/// A two-pole state variable filter in the trapezoidal form (A. Simper,
/// "Linear trapezoidal integrated state variable filter", 2013), cheap enough to
/// be tuned on every sample.
#[derive(Clone, Copy, Default)]
pub struct Svf {
    a1: f64,
    a2: f64,
    a3: f64,
    k: f64,
    hz: f64,
    s: [f64; 2],
}

impl Svf {
    /// Butterworth damping.
    pub const FLAT: f64 = core::f64::consts::SQRT_2;

    /// `k` is one over Q. Nothing is worked out while neither changes.
    #[inline(always)]
    pub fn tune(&mut self, hz: f64, k: f64, rate: f64) {
        if hz == self.hz && k == self.k {
            return;
        }
        let g = warp(hz, rate);
        (self.hz, self.k) = (hz, k);
        self.a1 = 1.0 / (1.0 + g * (g + k));
        self.a2 = g * self.a1;
        self.a3 = g * self.a2;
    }
    pub fn clear(&mut self) {
        self.s = [0.0; 2];
    }
    /// Low pass, band pass and high pass of `x`.
    #[inline(always)]
    pub fn tick(&mut self, x: f64) -> (f64, f64, f64) {
        let v3 = x - self.s[1];
        let v1 = self.a1 * self.s[0] + self.a2 * v3;
        let v2 = self.s[1] + self.a2 * self.s[0] + self.a3 * v3;
        let (a, b) = (2.0 * v1 - self.s[0], 2.0 * v2 - self.s[1]);
        // Both at once: one alone at zero would leave the other to fade very slowly.
        self.s = if a.abs() + b.abs() < 1e-15 { [0.0; 2] } else { [a, b] };
        (v2, v1, x - self.k * v1 - v2)
    }
}

/// Takes up a new choice by fading the effect out, switching and fading it in,
/// so a switch never clicks. 10 ms each way.
#[derive(Clone, Copy, Default)]
pub struct Switch {
    now: usize,
    gain: f64,
    started: bool,
    held: u32,
}

impl Switch {
    pub fn reset(&mut self) {
        *self = Switch::default();
    }
    /// Keeps the effect out for `samples` more, while it fills up.
    pub fn hold(&mut self, samples: u32) {
        self.held = samples;
    }
    /// The choice in use, the effect's share, and whether it has just changed.
    #[inline(always)]
    pub fn tick(&mut self, wanted: usize) -> (usize, f64, bool) {
        const STEP: f64 = 100.0 / RATE;
        if !self.started {
            *self = Switch { now: wanted, gain: 1.0, started: true, held: 0 };
            return (wanted, 1.0, false);
        }
        let mut changed = false;
        if wanted != self.now {
            self.gain -= STEP;
            if self.gain <= 0.0 {
                self.gain = 0.0;
                self.now = wanted;
                changed = true;
            }
        } else if self.held > 0 {
            self.held -= 1;
        } else if self.gain < 1.0 {
            self.gain = (self.gain + STEP).min(1.0);
        }
        (self.now, self.gain, changed)
    }
}

/// The rules every tool keeps, each shown to fail on a planted fake first.
#[cfg(test)]
pub(crate) mod rules {
    use crate::tools::reverb::space::planted::{self, plant, Fault};
    use crate::testkit::*;
    use crate::tool::Def;

    pub struct Rules<'a> {
        pub def: &'a Def,
        /// Settings that change nothing, when the tool has any.
        pub neutral: Option<&'a str>,
        /// Settings with everything going.
        pub busy: &'a str,
        /// Settings whose tail ends within `tail` samples.
        pub short: &'a str,
        pub tail: usize,
        /// The control, the range and the settings it is swept with.
        pub sweeps: &'a [(&'a str, f64, f64, &'a str)],
        /// Controls that move a filter's phase through the sound, where a
        /// setting in between is louder than both ends. The fast sweep is held
        /// against a slow one, as `sound-tests.md` defines the rule.
        pub slow_sweeps: &'a [(&'a str, f64, f64, &'a str)],
        /// A control the stepped fake moves: its index, name, range and settings.
        pub stepped: (usize, &'a str, f64, f64, &'a str),
    }

    pub fn every(r: Rules) {
        let kind = r.def.kind;
        plant(Fault::None);
        check_bypass(kind, r.busy).unwrap();
        let x = noise(48_000, 1, -10.0);
        let run = render(&one_tool(kind, r.busy, "", false), &[("T", &x)], 48_000, Options::default()).unwrap();
        assert!(max_difference(run.post("T"), &x).0 > 0.01, "the busy settings change the sound");
        if let Some(neutral) = r.neutral {
            check_neutral(kind, neutral).unwrap();
            plant(Fault::Uneven);
            check_neutral(kind, neutral).unwrap_err();
        }
        plant(Fault::None);
        check_start_position(kind, r.busy).unwrap();
        plant(Fault::Leftover);
        check_start_position(kind, r.busy).unwrap_err();
        plant(Fault::None);
        check_bad_input(kind, r.short, r.tail).unwrap();
        plant(Fault::Hiss);
        check_bad_input(kind, r.short, r.tail).unwrap_err();
        // With automatic level on, a render's stored gain depends on the whole
        // automation, so the moving and the still runs would be at different
        // levels. The core's level has its own tests.
        let level_fixed = |settings: &str| if r.def.auto.level { format!(r#"{settings},"auto_level":false"#) } else { settings.to_string() };
        for &(control, from, to, settings) in r.sweeps {
            plant(Fault::None);
            check_sweep(kind, &level_fixed(settings), control, from, to).unwrap_or_else(|e| panic!("{control} {settings}: {e}"));
        }
        for &(control, from, to, settings) in r.slow_sweeps {
            plant(Fault::None);
            against_slow(kind, &level_fixed(settings), control, from, to, Fault::None).unwrap_or_else(|e| panic!("{control} {settings}: {e}"));
        }
        let (index, control, from, to, settings) = r.stepped;
        plant(Fault::Stepped(index, 12.0));
        check_sweep(kind, &level_fixed(settings), control, from, to).expect_err("a stepped control must fail");
        against_slow(kind, &level_fixed(settings), control, from, to, Fault::Stepped(index, 12.0)).expect_err("a stepped control must fail");
        plant(Fault::None);
        planted::check_allocations(r.def, r.busy).unwrap();
        plant(Fault::Allocates);
        assert!(planted::check_allocations(r.def, r.busy).unwrap_err().starts_with("playing"));
        plant(Fault::None);
    }

    /// A 50 ms sweep adds no step above -60 dBFS over the same sweep made
    /// slowly, or over either end. `fault` is planted in the fast run only.
    pub fn against_slow(kind: &str, params: &str, control: &str, from: f64, to: f64, fault: Fault) -> Result<(), String> {
        let x = sine(48000, 220.0, -6.0);
        let song = one_tool(kind, params, "", false);
        let run = |points: String| {
            let song = song.replacen("\"T\":{", &format!("\"T\":{{\"automation\":{{\"fx\":[{{\"tool\":\"x\",\"param\":\"{control}\",\"points\":{points}}}]}},"), 1);
            let out = render(&song, &[("T", &x)], 48000, Options::default()).unwrap();
            out.post("T")[0].windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0f32, f32::max)
        };
        plant(Fault::None);
        let reference = run(format!("[[0.05,{from}],[0.45,{to}]]")).max(run(format!("[[0.25,{from}]]"))).max(run(format!("[[0.25,{to}]]")));
        plant(fault);
        let fast = run(format!("[[0.25,{from}],[0.275,{to}]]"));
        plant(Fault::None);
        if fast <= reference + 0.001 {
            Ok(())
        } else {
            Err(format!("sweep: a step of {fast}, the slow sweep needs {reference}"))
        }
    }

    /// The host's piece lengths never change the sound.
    pub fn pieces(def: &Def, set: &[(&str, f64)]) {
        plant(Fault::None);
        let params = planted::params(def, set, &[]);
        planted::check_pieces(&mut || (def.make)(&params), &params).unwrap();
        planted::check_pieces(&mut || Box::new(planted::PerCall(0)), &params).unwrap_err();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::{sin, tan, PI};

    #[test]
    fn the_cheap_sine_and_warp_match_the_library() {
        let worst = |f: &dyn Fn(f64) -> f64| (0..20_000).map(|i| (f(i as f64 / 997.0 - 7.0) - sin(2.0 * PI * (i as f64 / 997.0 - 7.0))).abs()).fold(0.0, f64::max);
        assert!(worst(&sine) < 1e-7, "{}", worst(&sine));
        assert!(worst(&|c| sine(c + 0.001)) > 1e-3, "a shifted sine must fail");
        for hz in [20.0, 440.0, 8000.0, 20000.0] {
            assert!((warp(hz, RATE) / tan(PI * hz / RATE) - 1.0).abs() < 1e-5, "{hz}");
        }
    }

    #[test]
    fn a_new_speed_keeps_the_phase_and_a_reset_returns_to_the_grid() {
        let mut c = Clock::default();
        c.set(1000.0, 0);
        let before = c.phase(12_345);
        c.set(700.0, 12_345);
        assert!((c.phase(12_345) - before).abs() < 1e-9);
        assert!((c.phase(12_345) - 12_345.0 / 700.0).abs() > 0.1, "a plain division must fail");
        c.reset();
        c.set(700.0, 12_345);
        assert_eq!(c.phase(12_345), 12_345.0 / 700.0);
    }

    #[test]
    fn shapes_stay_in_range_and_never_step() {
        for kind in 0..SHAPES.len() {
            let mut last = shape(kind, -1e-6, 0.01);
            for i in 0..100_000 {
                let v = shape(kind, i as f64 / 50_000.0, 0.01);
                assert!(v.abs() <= 1.0 + 1e-9, "{kind}");
                assert!((v - last).abs() < 0.02, "{kind} steps at {i}");
                last = v;
            }
        }
        // A plain square jumps by 2.
        assert!((if frac(0.49999) < 0.5 { 1.0 } else { -1.0f64 } - if frac(0.50001) < 0.5 { 1.0 } else { -1.0 }).abs() > 0.02);
    }
}
