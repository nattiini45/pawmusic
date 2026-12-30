//! `paw:filter`: playing filters, moved by the level of the sound or of another
//! track and by an LFO in time with the song.
//!
//! All four characters are trapezoidal (zero-delay feedback) filters run
//! oversampled (`over.rs`), four times in version 1 and eight times in version 2,
//! which also anti-aliases the drive curve by its antiderivative (Parker,
//! Zavalishin and Le Bivic, DAFx 2016): the state variable filter of A. Simper
//! ("Linear trapezoidal integrated state variable filter", 2013) and the four
//! pole ladder with a saturator in its loop and mixed pole outputs, after
//! V. Zavalishin, "The Art of VA Filter Design" (2018), and A. Huovilainen,
//! "Non-linear digital implementation of the Moog ladder filter" (DAFx 2004).

use super::chorus::motion::{soft, warp, Clock, Switch, NOTES, NOTE_QUARTERS, SHAPES, shape};
use super::drive::over::{self, Downsampler, Lane, Upsampler, F2};
use crate::math::{db_fast, exp2_fast, gain_fast, log2_fast, time_coef};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, RATE, EARLIER};

const TYPE: usize = 0;
const CHARACTER: usize = 1;
const SWEEP: usize = 2;
const LOW: usize = 3;
const HIGH: usize = 4;
const RESONANCE: usize = 5;
const DRIVE: usize = 6;
const ENV: usize = 7;
const ATTACK: usize = 8;
const RELEASE: usize = 9;
const LFO: usize = 10;
const SYNC: usize = 11;
const NOTE: usize = 12;
const RATE_HZ: usize = 13;
const SHAPE: usize = 14;
const SPREAD: usize = 15;

const OS: usize = 4;
const FINE_OS: usize = 8;

/// Version 2's controls: version 1's, and which of the two plays.
const CONTROLS_2: &[Control] = &{
    let mut all = [CONTROLS[0]; CONTROLS.len() + 1];
    let mut i = 0;
    while i < CONTROLS.len() {
        all[i] = CONTROLS[i];
        i += 1;
    }
    all[CONTROLS.len()] = Control::choice("detail", "Detail", &["smooth", EARLIER], 0, "How the filter sounds under a hard Drive.")
        .heard_as(&[
            "Drive growls without a grainy buzz on high notes.",
            "The earlier filter, with its grainy buzz under a hard Drive.",
        ])
        .structural();
    all
};
/// Samples between two points where the controls are read.
const EVERY: i64 = 8;
const REF: f64 = 0.25;
const TYPES: &[&str] = &["lowpass", "highpass", "bandpass", "notch"];
const CHARACTERS: &[&str] = &["clean", "steep", "ladder", "dirty"];
const CLEAN: usize = 0;
const STEEP: usize = 1;
const LADDER: usize = 2;

const CONTROLS: &[Control] = &[
    Control::choice("type", "Type", TYPES, 0, "Which part of the sound passes."),
    Control::choice("character", "Character", CHARACTERS, LADDER, "Clean is gentle, steep cuts harder, ladder sings, dirty growls."),
    Control::linear("sweep_pct", "Sweep", "%", 0.0, 100.0, 50.0, 1.0, "Moves the cut from the low end to the high end."),
    Control::log("low_hz", "Low end", "Hz", 20.0, 2000.0, 80.0, 1.0, "Where the cut is with Sweep at 0."),
    Control::log("high_hz", "High end", "Hz", 200.0, 18000.0, 12000.0, 1.0, "Where the cut is with Sweep at 100."),
    Control::linear("resonance_pct", "Resonance", "%", 0.0, 100.0, 35.0, 1.0, "How much the cut rings; near 100 the ladder sings on its own."),
    Control::linear("drive_db", "Drive", "dB", 0.0, 36.0, 6.0, 0.1, "Pushes the filter into its curve."),
    Control::linear("env_oct", "Level moves", "oct", -6.0, 6.0, 1.5, 0.1, "How far the level of the sound, or of a connected track, moves the cut."),
    Control::log("attack_ms", "Attack", "ms", 0.5, 500.0, 10.0, 0.1, "How fast the level movement rises."),
    Control::log("release_ms", "Release", "ms", 5.0, 2000.0, 180.0, 1.0, "How fast it falls back."),
    Control::linear("lfo_oct", "Tempo moves", "oct", 0.0, 6.0, 0.0, 0.1, "How far the rhythmic movement moves the cut."),
    Control::switch("sync", "Follow tempo", true, "The movement is a note value of the song instead of Hz.").fixed(),
    Control::choice("note", "Note", NOTES, 8, "One movement lasts this long with Follow tempo on.").fixed(),
    Control::log("rate_hz", "Rate", "Hz", 0.02, 20.0, 1.0, 0.01, "Movements per second with Follow tempo off.").fixed(),
    Control::choice("shape", "Shape", SHAPES, 0, "The shape of the rhythmic movement."),
    Control::linear("spread_pct", "Spread", "%", 0.0, 100.0, 0.0, 1.0, "How far the two sides move apart."),
];

/// `soft` for both sides at once.
#[inline(always)]
fn soft2(x: F2) -> F2 {
    let (top, zero) = (F2::splat(3.0), F2::splat(0.0));
    let x = zero - (zero - x.min(top)).min(top);
    let n = F2::splat(27.0);
    x * (n + x * x) / (n + F2::splat(9.0) * x * x)
}

/// The integral of `soft`: `x/9 + (8/3) x/(x^2+3)` inside 3, the flat top outside.
#[inline(always)]
fn soft_area(x: f64) -> f64 {
    let size = x.abs();
    if size <= 3.0 {
        size * size / 18.0 + (4.0 / 3.0) * libm::log(size * size + 3.0)
    } else {
        0.5 + (4.0 / 3.0) * libm::log(12.0) + (size - 3.0)
    }
}

/// Above this step between two inputs the average of `soft` comes from its
/// integral; below it two-point Gauss quadrature is within 2e-6 of it and far
/// cheaper.
const STEEP_STEP: f64 = 0.25;

/// The drive curve of version 2: `soft` averaged over the step from the last
/// input, which keeps what a hard drive makes above the band from folding back.
#[derive(Clone, Copy)]
struct Smooth {
    last: F2,
}

impl Smooth {
    fn new() -> Smooth {
        Smooth { last: F2::splat(0.0) }
    }

    #[inline(always)]
    fn tick(&mut self, x: F2) -> F2 {
        let last = core::mem::replace(&mut self.last, x);
        let (half, step) = (F2::splat(0.5), x - last);
        if (step.abs().a() <= STEEP_STEP) && (step.abs().b() <= STEEP_STEP) {
            let mid = (x + last) * half;
            // Half the step over the square root of three.
            let apart = step * F2::splat(0.288_675_134_594_812_9);
            return (soft2(mid - apart) + soft2(mid + apart)) * half;
        }
        let side = |v: f64, last: f64| {
            let step = v - last;
            if step.abs() > 1e-5 { (soft_area(v) - soft_area(last)) / step } else { soft(0.5 * (v + last)) }
        };
        F2::new(side(x.a(), last.a()), side(x.b(), last.b()))
    }
}

/// Filter states of both sides, for either form.
#[derive(Clone, Copy)]
struct Sides {
    s: [F2; 4],
}

impl Sides {
    fn new() -> Sides {
        Sides { s: [F2::splat(0.0); 4] }
    }

    /// A state variable filter; `k` is one over Q and `a` is
    /// 1 / (1 + g (g + k)). Returns (low, band, high). `squash` is how much of
    /// `soft` the first state takes each step: 1 at version 1's rate, and less
    /// at a higher one, so that it takes as much per second.
    #[inline(always)]
    fn svf(&mut self, at: usize, x: F2, g: F2, a: F2, k: F2, squash: Option<f64>) -> (F2, F2, F2) {
        let v3 = x - self.s[at + 1];
        let v1 = a * self.s[at] + g * a * v3;
        let v2 = self.s[at + 1] + g * v1;
        let mut s0 = v1 + v1 - self.s[at];
        match squash {
            Some(share) if share < 1.0 => s0 = s0 + (soft2(s0) - s0) * F2::splat(share),
            Some(_) => s0 = soft2(s0),
            None => {}
        }
        self.s[at] = s0;
        self.s[at + 1] = v2 + v2 - self.s[at + 1];
        (v2, v1, x - k * v1 - v2)
    }

    /// The ladder; returns the output for `kind`.
    #[inline(always)]
    fn ladder(&mut self, x: F2, t: &Set, kind: usize, smooth: Option<&mut Smooth>) -> F2 {
        let (gg, g2) = (t.gg, t.gg * t.gg);
        let fed = t.inv * (g2 * gg * self.s[0] + g2 * self.s[1] + gg * self.s[2] + self.s[3]);
        let k = t.k;
        let mut y = [F2::splat(0.0); 5];
        let into = (x - k * fed) * t.loop_gain;
        y[0] = match smooth {
            Some(s) => s.tick(into),
            None => soft2(into),
        };
        for i in 0..4 {
            let v = (y[i] - self.s[i]) * gg;
            y[i + 1] = v + self.s[i];
            self.s[i] = y[i + 1] + v;
        }
        let c = F2::splat;
        match kind {
            0 => y[4] * (c(1.0) + c(0.5) * k),
            1 => y[0] - c(4.0) * y[1] + c(6.0) * y[2] - c(4.0) * y[3] + y[4],
            2 => c(4.0) * (y[2] - c(2.0) * y[3] + y[4]),
            _ => (y[0] - c(2.0) * y[1] + c(2.0) * y[2]) * (c(1.0) + c(0.25) * k),
        }
    }

    #[inline(always)]
    fn flush(&mut self) {
        let size: F2 = self.s.iter().fold(F2::splat(0.0), |a, v| a + v.abs());
        let keep = [size.a() >= 1e-14, size.b() >= 1e-14];
        if !(keep[0] && keep[1]) {
            for v in &mut self.s {
                *v = F2::new(if keep[0] { v.a() } else { 0.0 }, if keep[1] { v.b() } else { 0.0 });
            }
        }
    }

    fn silent(&self) -> bool {
        self.s.iter().all(|v| v.a() == 0.0 && v.b() == 0.0)
    }
}

/// What the controls and movements come to at one point. It is worked out every
/// `EVERY` samples of the song and moves straight in between.
#[derive(Clone, Copy)]
struct Set {
    g: F2,
    /// g / (1 + g), 1 / (1 + g) and the ladder loop's 1 / (1 + k gg^4).
    gg: F2,
    inv: F2,
    loop_gain: F2,
    /// The feedback of the form in use.
    k: F2,
    /// The state variable filter's 1 / (1 + g (g + k)), for each stage.
    a: F2,
    a2: F2,
    drive: f64,
    out_gain: f64,
    pushed: f64,
}

impl Set {
    #[inline(always)]
    fn towards(&self, to: &Set, t: f64) -> Set {
        let v = F2::splat(t);
        let mix = |a: F2, b: F2| a + (b - a) * v;
        Set {
            g: mix(self.g, to.g),
            gg: mix(self.gg, to.gg),
            inv: mix(self.inv, to.inv),
            loop_gain: mix(self.loop_gain, to.loop_gain),
            k: mix(self.k, to.k),
            a: mix(self.a, to.a),
            a2: mix(self.a2, to.a2),
            drive: self.drive + (to.drive - self.drive) * t,
            out_gain: self.out_gain + (to.out_gain - self.out_gain) * t,
            pushed: self.pushed + (to.pushed - self.pushed) * t,
        }
    }
}

struct Filter {
    os: usize,
    /// Version 2 only.
    smooth: Option<Smooth>,
    up: Upsampler<F2>,
    down: Downsampler<F2>,
    sides: Sides,
    env: f64,
    /// The cut without its movement, in octaves, as it glides.
    base: Option<f64>,
    glide: f64,
    attack: f64,
    release: f64,
    clock: Clock,
    switch: Switch,
    /// The settings at the last point and the next one.
    points: Option<(Set, Set)>,
    quiet: u32,
}

impl Filter {
    /// The settings at sample `i` of the piece, for `character`.
    fn set(&mut self, io: &Io, i: usize, character: usize, shape_kind: usize, lead: f64) -> Set {
        let level = ((db_fast(lead.max(1e-9)) + 48.0) / 48.0).clamp(0.0, 1.0);
        let sweep = io.ramp(SWEEP, i) * 0.01;
        let low = log2_fast(io.ramp(LOW, i));
        let target = low + sweep * (log2_fast(io.ramp(HIGH, i)) - low);
        let still = self.base.map_or(target, |b| if (b - target).abs() < 1e-4 { target } else { b + self.glide * (target - b) });
        self.base = Some(still);
        let base = still + io.ramp(ENV, i) * level;
        let depth = io.ramp(LFO, i);
        let spread = io.ramp(SPREAD, i) * 0.01;
        let phase = self.clock.phase(io.frame + i as i64);
        let mut g = [0.0; 2];
        for (side, g) in g.iter_mut().enumerate() {
            let moved = if depth > 0.0 { depth * shape(shape_kind, phase + side as f64 * 0.25 * spread, 0.02) } else { 0.0 };
            let apart = if side == 0 { -0.25 } else { 0.25 } * spread;
            let hz = exp2_fast(base + moved + apart).clamp(20.0, 20000.0);
            *g = warp(hz, RATE * self.os as f64);
        }
        let res = io.ramp(RESONANCE, i) * 0.01;
        let drive_db = io.ramp(DRIVE, i);
        let drive = gain_fast(drive_db);
        let k = match character {
            LADDER => 4.3 * res,
            CLEAN | STEEP => 2.0 - 1.97 * res,
            _ => 1.6 - 1.62 * res,
        };
        let inv = [1.0 / (1.0 + g[0]), 1.0 / (1.0 + g[1])];
        let gg = [g[0] * inv[0], g[1] * inv[1]];
        let pair = |f: &dyn Fn(usize) -> f64| F2::new(f(0), f(1));
        Set {
            g: F2::new(g[0], g[1]),
            gg: F2::new(gg[0], gg[1]),
            inv: F2::new(inv[0], inv[1]),
            loop_gain: pair(&|c| 1.0 / (1.0 + k * gg[c] * gg[c] * gg[c] * gg[c])),
            k: F2::splat(k),
            a: pair(&|c| 1.0 / (1.0 + g[c] * (g[c] + k))),
            a2: pair(&|c| 1.0 / (1.0 + g[c] * (g[c] + k.max(0.8)))),
            drive,
            // A signal peaking at a quarter of full keeps its level at any drive.
            out_gain: soft(REF) / soft(REF * drive),
            pushed: (drive_db / 6.0).min(1.0),
        }
    }
}

impl Tool for Filter {
    fn build_up(&self) -> usize {
        // The level follower that moves the cutoff has to catch up.
        (0.25 * RATE) as usize
    }
    fn latency(&self) -> usize {
        over::latency(self.os)
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover) {
            self.clock.nudge();
            return;
        }
        self.up.reset();
        self.down.reset();
        self.sides = Sides::new();
        self.points = None;
        if let Some(s) = &mut self.smooth {
            *s = Smooth::new();
        }
        self.env = 0.0;
        self.base = None;
        self.clock.reset();
        self.switch.reset();
        self.quiet = 0;
    }
    fn settled(&self) -> bool {
        self.quiet > 4096 && self.env == 0.0 && self.sides.silent()
    }
    fn update(&mut self, p: &Params) {
        self.attack = time_coef(p.get(ATTACK), RATE);
        self.release = time_coef(p.get(RELEASE), RATE);
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let p = io.params;
        let period = if p.get(SYNC) >= 0.5 { io.quarter * NOTE_QUARTERS[p.get(NOTE) as usize] } else { RATE / p.get(RATE_HZ) };
        self.clock.set(period, io.frame);
        let wanted = p.get(TYPE) as usize + 4 * p.get(CHARACTER) as usize;
        let shape_kind = p.get(SHAPE) as usize;
        let mut lead = [0.0f64; crate::tool::CHUNK];
        match io.key() {
            Some((l, r)) => {
                for i in 0..n {
                    lead[i] = l[i].abs().max(r[i].abs()) as f64;
                }
            }
            None => {
                for i in 0..n {
                    lead[i] = io.left[i].abs().max(io.right[i].abs()) as f64;
                }
            }
        }
        for i in 0..n {
            let (kind, fade, changed) = self.switch.tick(wanted);
            if changed {
                self.sides = Sides::new();
                self.points = None;
            }
            let (kind, character) = (kind % 4, kind / 4);
            let x = [io.left[i] as f64, io.right[i] as f64];
            self.quiet = if x == [0.0; 2] { self.quiet.saturating_add(1) } else { 0 };
            let c = if lead[i] > self.env { self.attack } else { self.release };
            self.env += c * (lead[i] - self.env);
            if self.env < 1e-9 {
                self.env = 0.0;
            }
            let at = (io.frame + i as i64).rem_euclid(EVERY) as usize;
            if at == 0 || self.points.is_none() {
                let next = self.set(io, i, character, shape_kind, self.env);
                let last = self.points.map_or(next, |p| p.1);
                self.points = Some((last, next));
            }
            let Some((from, to)) = &self.points else { continue };
            let t = from.towards(to, (at + 1) as f64 / EVERY as f64);
            let mut high = [F2::splat(0.0); over::MAX];
            self.up.tick(F2::new(x[0], x[1]), &mut high);
            let c = F2::splat;
            match character {
                LADDER => {
                    for v in high.iter_mut().take(self.os) {
                        *v = self.sides.ladder(*v * c(t.drive), &t, kind, self.smooth.as_mut()) * c(t.out_gain);
                    }
                }
                CLEAN | STEEP => {
                    let pick = |low: F2, band: F2, high: F2, x: F2| match kind {
                        0 => low,
                        1 => high,
                        2 => band * t.k,
                        _ => x - t.k * band,
                    };
                    let steep_k = F2::new(t.k.a().max(0.8), t.k.b().max(0.8));
                    for v in high.iter_mut().take(self.os) {
                        let into = *v * c(t.drive);
                        let curved = match &mut self.smooth {
                            Some(s) => s.tick(into),
                            None => soft2(into),
                        };
                        let x = *v + c(t.pushed) * (curved - *v);
                        let (l, b, h) = self.sides.svf(0, x, t.g, t.a, t.k, None);
                        let mut out = pick(l, b, h, x);
                        if character == STEEP {
                            let (l, b, h) = self.sides.svf(2, out, t.g, t.a2, steep_k, None);
                            out = pick(l, b, h, out);
                        }
                        *v = out * c(t.out_gain);
                    }
                }
                _ => {
                    for v in high.iter_mut().take(self.os) {
                        // Pushed off centre, so even harmonics come too.
                        let into = *v * c(t.drive) + c(0.3);
                        let curved = match &mut self.smooth {
                            Some(s) => s.tick(into),
                            None => soft2(into),
                        };
                        let x = curved - c(soft(0.3));
                        let (l, b, h) = self.sides.svf(0, x, t.g, t.a, t.k, Some(OS as f64 / self.os as f64));
                        *v = c(t.out_gain)
                            * match kind {
                                0 => l,
                                1 => h,
                                2 => b,
                                _ => x - t.k * b,
                            };
                    }
                }
            }
            let out = self.down.tick(&mut high);
            io.left[i] = (out.a() * fade) as f32;
            io.right[i] = (out.b() * fade) as f32;
        }
        self.sides.flush();
        let low = log2_fast(p.get(LOW));
        let top = exp2_fast(low + p.get(SWEEP) * 0.01 * (log2_fast(p.get(HIGH)) - low));
        io.meters[0] = top as f32;
        #[cfg(test)]
        super::reverb::space::planted::spoil(io);
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    build(params, false)
}

fn make_fine(params: &Params) -> Box<dyn Tool> {
    build(params, true)
}

fn build(params: &Params, fine: bool) -> Box<dyn Tool> {
    let os = if fine { FINE_OS } else { OS };
    let mut t = Filter { os, smooth: fine.then(Smooth::new), up: Upsampler::new(os), down: Downsampler::new(os), sides: Sides::new(), points: None, env: 0.0, base: None, glide: time_coef(25.0, RATE / EVERY as f64), attack: 1.0, release: 1.0, clock: Clock::default(), switch: Switch::default(), quiet: 0 };
    t.update(params);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:filter",
    version: 1,
    label: "Playing filter",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: &["cutoff_hz"],
    auto: Auto::LEVEL,
    make,
}, Def {
    kind: "paw:filter",
    version: 2,
    label: "Playing filter",
    status: Status::Ready,
    controls: CONTROLS_2,
    groups: &[],
    key: true,
    meters: &["cutoff_hz"],
    auto: Auto::LEVEL,
    make: make_fine,
}];

#[cfg(test)]
mod tests {
    use super::super::chorus::motion::rules::{self, Rules};
    use super::*;
    use crate::testkit::*;

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        for (def, character) in DEFS.iter().flat_map(|d| CHARACTERS.iter().map(move |c| (d, c))) {
            let base = format!(r#"{{"character":"{character}"}}"#);
            let busy = format!(r#"{{"character":"{character}","resonance_pct":80,"drive_db":18,"lfo_oct":3,"note":"1/8","spread_pct":50}}"#);
            rules::every(Rules {
                def,
                neutral: None,
                busy: &busy,
                short: &base,
                tail: 3000,
                sweeps: &[("resonance_pct", 0.0, 100.0, &base), ("drive_db", 0.0, 36.0, &base), ("env_oct", -6.0, 6.0, &base), ("lfo_oct", 0.0, 6.0, &base), ("spread_pct", 0.0, 100.0, &base)],
                slow_sweeps: &[("sweep_pct", 0.0, 100.0, &base), ("low_hz", 20.0, 2000.0, &base), ("high_hz", 200.0, 18000.0, &base), ("type", 0.0, 3.0, &base), ("character", 0.0, 3.0, &base)],
                stepped: (DRIVE, "drive_db", 0.0, 36.0, &base),
            });
        }
        for def in DEFS {
            rules::pieces(def, &[("character", 2.0), ("lfo_oct", 4.0), ("env_oct", -3.0), ("resonance_pct", 90.0), ("drive_db", 24.0)]);
        }
    }

    /// The quadrature and the integral give the same average where one takes over
    /// from the other, and both match a brute-force average.
    #[test]
    fn the_smooth_curve_is_the_average_of_the_curve() {
        for (from, to) in [(0.1, 0.35), (0.1, 0.5), (-0.1, 0.14), (2.8, 3.25), (-0.3, 0.3), (-8.0, 5.0), (3.4, 9.0), (1.2, 1.2)] {
            let mut smooth = Smooth::new();
            smooth.tick(F2::splat(from));
            let got = smooth.tick(F2::splat(to)).a();
            let steps = 20_000;
            let brute = (0..steps).map(|i| soft(from + (to - from) * (i as f64 + 0.5) / steps as f64)).sum::<f64>() / steps as f64;
            assert!((got - brute).abs() < 3e-6, "{from} to {to}: {got} against {brute}");
        }
    }

    #[test]
    fn the_ladder_rings_on_its_own() {
        let x = stereo(48_000, |i| if i < 4 { (0.5, 0.5) } else { (0.0, 0.0) });
        let ring = |res: u32| {
            let params = format!(r#"{{"character":"ladder","resonance_pct":{res},"sweep_pct":30,"env_oct":0}}"#);
            let run = render(&one_tool("paw:filter", &params, r#""auto_level":false"#, false), &[("T", &x)], 48_000, Options::default()).unwrap();
            run.post("T")[0][24_000..].iter().fold(0.0f32, |m, v| m.max(v.abs()))
        };
        assert!(ring(100) > 0.01, "{}", ring(100));
        assert!(ring(30) < 1e-6, "a plain filter dies away");
    }

    #[test]
    fn another_track_moves_the_cut() {
        let x = noise(48_000, 4, -18.0);
        let quiet = stereo(48_000, |_| (0.0, 0.0));
        let loud = sine(48_000, 100.0, -3.0);
        let song = one_tool("paw:filter", r#"{"sweep_pct":20,"env_oct":4}"#, r#""auto_level":false"#, true);
        let run = |key: &Stereo| {
            let out = render(&song, &[("T", &x), ("K", key)], 48_000, Options::default()).unwrap();
            out.post("T")[0][24_000..].iter().map(|v| v * v).sum::<f32>()
        };
        assert!(run(&loud) > 3.0 * run(&quiet), "{} {}", run(&loud), run(&quiet));
    }

    #[test]
    fn drive_adds_harmonics_and_a_plain_filter_does_not() {
        let x = sine(96_000, 200.0, -12.0);
        let third = |kind: &str, params: &str| {
            let y = render(&one_tool(kind, params, r#""auto_level":false"#, false), &[("T", &x)], 96_000, Options::default()).unwrap().post("T")[0][48_000..].to_vec();
            let at = |hz: f64| {
                let (mut re, mut im) = (0.0, 0.0);
                for (i, v) in y.iter().enumerate() {
                    let a = 2.0 * std::f64::consts::PI * hz * i as f64 / RATE;
                    re += *v as f64 * a.cos();
                    im += *v as f64 * a.sin();
                }
                (re * re + im * im).sqrt()
            };
            20.0 * (at(600.0) / at(200.0) + 1e-12).log10()
        };
        for character in CHARACTERS {
            let driven = third("paw:filter", &format!(r#"{{"character":"{character}","drive_db":30,"sweep_pct":80,"env_oct":0}}"#));
            println!("{character}: third harmonic {driven:.1} dB");
            assert!(driven > -30.0, "{character} {driven}");
        }
        let plain = third("paw:eq", r#"{"bands":[{"id":"a","type":"lowpass","hz":6000}]}"#);
        println!("plain filter: {plain:.1} dB");
        assert!(plain < -80.0);
    }
}
