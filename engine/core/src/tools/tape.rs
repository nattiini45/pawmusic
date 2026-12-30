//! `paw:tape`: a tape machine's colour. Recording emphasis, a curve with memory,
//! playback de-emphasis, the head bump and the top loss of the chosen speed,
//! and optional hiss and speed wander.
//!
//! The curve runs four times oversampled with antiderivative anti-aliasing
//! (`over.rs`). Its memory is a set of play (backlash) operators (Krasnosel'skii
//! and Pokrovskii, "Systems with Hysteresis", 1989) whose width grows with the
//! square of the level, as the loop width does in Rayleigh's law (Lord Rayleigh,
//! "Notes on electricity and magnetism", Phil. Mag. 1887), so quiet sound stays
//! linear. Version 2 also follows the wave's turning points between samples (a
//! parabola through three of them) and anti-aliases the operators' own corners,
//! both of which folded back as false tones in version 1. Emphasis around the curve makes loud highs give way before lows, so
//! level and tone change together. Filters after Simper (2013), the emphasis
//! pair is an exact inverse. Speed wander reads a delay line with four-point
//! cubic interpolation and depends only on the song position.

use crate::math::{db_to_lin, gain_fast, pow, time_coef};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, EARLIER, RATE};
use crate::tools::drive::over::{self, Downsampler, Upsampler};
use crate::tools::limit::dsp::{turn, Pair, PairSvf, Svf};

const SPEED: usize = 0;
const DRIVE: usize = 1;
const BIAS: usize = 2;
const BUMP: usize = 3;
const TOP: usize = 4;
const HISS: usize = 5;
const WOW: usize = 6;
const INPUT: usize = 7;
const TUNING: usize = 8;

const CONTROLS: &[Control] = &[
    Control::choice("speed", "Speed", &["7.5", "15", "30"], 1, "Tape speed in inches per second: slower is warmer and rolls off more."),
    Control::linear("drive_db", "Drive", "dB", -6.0, 18.0, 0.0, 0.1, "How hard the tape is hit; the level stays, the colour changes."),
    Control::linear("bias", "Bias", "", -1.0, 1.0, 0.0, 0.01, "Below 0 adds edge and grit; above 0 is cleaner and darker."),
    Control::linear("low_bump_db", "Low bump", "dB", 0.0, 6.0, 1.5, 0.1, "The lift the playback head adds in the lows, at a frequency set by speed."),
    Control::linear("top_loss", "Top loss", "", 0.0, 1.0, 0.5, 0.01, "How much of the very top the tape loses."),
    Control::linear("hiss", "Hiss", "", 0.0, 1.0, 0.0, 0.01, "Tape noise; 0 adds none."),
    Control::linear("wow", "Wow", "", 0.0, 1.0, 0.0, 0.01, "Slow and fast wavering of the pitch; 0 holds it still."),
    Control::linear("input_db", "Input", "dB", -24.0, 24.0, 0.0, 0.1, "Level into the machine."),
    Control::choice("tuning", "Tuning", &["one", "two", "three"], 0, "Which of three tunings of the machine plays; the first is the plainest.").fixed()
        .named(&["Classic", "Thick", "Open"])
        .heard_as(&["Balanced, the plainest.", "More of the tape's own weight: warmer, with a softer top.", "The clearest top and the cleanest."]),
];

const FACTOR: usize = 4;
/// Version 2 at its finest.
const FINEST: usize = 8;

/// Version 2's controls: version 1's, and how far its ghost tones are pushed down.
const CONTROLS_2: &[Control] = &{
    let mut all = [CONTROLS[0]; CONTROLS.len() + 1];
    let mut i = 0;
    while i < CONTROLS.len() {
        all[i] = CONTROLS[i];
        i += 1;
    }
    all[CONTROLS.len()] = Control::choice("detail", "Detail", &["clean", "finest", EARLIER], 0, "How clean high notes come off the tape.")
        .heard_as(&[
            "Faint ghost tones under high notes.",
            "Ghost tones all but gone; takes about 5% of a processor core per tape, against 3% for clean.",
            "The earlier tape, with its ghost tones on high notes.",
        ])
        .structural();
    all
};
/// Delay the wavering pitch needs on top of the oversampling.
const RESERVE: usize = 24;
const LINE: usize = 64;
const PLAYS: usize = 3;
/// Width of each play operator, per squared level.
const WIDTHS: [f64; PLAYS] = [0.06, 0.15, 0.35];

/// What one tuning changes: how much memory the curve has, how much sooner the
/// negative side bends, and the extra emphasis in dB.
#[derive(Clone, Copy)]
struct Tuning {
    memory: f64,
    low_side: f64,
    emphasis: f64,
}

const TUNINGS: [Tuning; 3] = [
    Tuning { memory: 0.5, low_side: 0.92, emphasis: 0.0 },
    Tuning { memory: 0.8, low_side: 0.85, emphasis: 2.0 },
    Tuning { memory: 0.3, low_side: 1.0, emphasis: -2.0 },
];

/// Per speed: emphasis lift and corner, bump frequency and top corner.
const SPEEDS: [(f64, f64, f64, f64); 3] = [(9.0, 2500.0, 50.0, 12000.0), (7.0, 3500.0, 75.0, 17000.0), (5.0, 5000.0, 115.0, 21000.0)];

/// `x / sqrt(1 + x^2)`, the negative side reaching full level sooner, with its
/// integral, both sides at once.
#[derive(Clone, Copy)]
struct Sat {
    low: f64,
}

impl Sat {
    #[inline(always)]
    fn scale(&self, x: Pair) -> Pair {
        Pair::splat(0.0).pick(x, Pair::splat(self.low), Pair::splat(1.0))
    }
    #[inline(always)]
    fn value(&self, x: Pair) -> Pair {
        let k = self.scale(x);
        let u = x / k;
        k * u / (Pair::splat(1.0) + u * u).sqrt()
    }
    #[inline(always)]
    fn integral(&self, x: Pair) -> Pair {
        let k = self.scale(x);
        let u = x / k;
        k * k * ((Pair::splat(1.0) + u * u).sqrt() - Pair::splat(1.0))
    }
}

struct Side {
    up: Upsampler,
    down: Downsampler,
}

struct Tape {
    /// Times oversampled.
    factor: usize,
    side: [Side; 2],
    pre: PairSvf,
    air: PairSvf,
    de: PairSvf,
    low_cut: PairSvf,
    bump: PairSvf,
    top: PairSvf,
    /// The recording level the memory of the curve follows.
    level: Pair,
    rise: f64,
    fall: f64,
    plays: [Pair; PLAYS],
    /// Version 2 only: the same memory as the distance of the input from each
    /// operator, and the last two oversampled inputs.
    fine: Option<Fine>,
    /// The last input of the curve, for its anti-aliasing.
    last: Pair,
    line: [[f64; 2]; LINE],
    sat: Sat,
    memory: f64,
    air_on: bool,
    at: usize,
    hiss: f64,
    wow: f64,
    input: f64,
}

/// The play operators of version 2. `lag` is what version 1 keeps as
/// `input - operator`, so it is the input clipped to the operator's width and
/// its average over each step is exact.
#[derive(Clone, Copy)]
struct Fine {
    lag: [Pair; PLAYS],
    /// The last input and the one before.
    last: Pair,
    before: Pair,
}

impl Fine {
    fn new() -> Fine {
        let zero = Pair::splat(0.0);
        Fine { lag: [zero; PLAYS], last: zero, before: zero }
    }

    /// The operators' lags, summed and averaged over the step to `u`.
    #[inline(always)]
    fn step(&mut self, u: Pair, widths: &[Pair; PLAYS], width: Pair) -> Pair {
        let (zero, half) = (Pair::splat(0.0), Pair::splat(0.5));
        let mid = self.last;
        let (old_step, step) = (mid - self.before, u - mid);
        // How far past the middle sample the wave went, if it turned there: the
        // top of the parabola through the last three.
        let turn = old_step * step;
        let sides = turn.get();
        let beyond = if sides[0] >= 0.0 && sides[1] >= 0.0 {
            zero
        } else {
            let across = u - self.before;
            let over = zero - across * across / (Pair::splat(8.0) * (step - old_step));
            zero.pick(turn, over, zero)
        };
        self.before = mid;
        self.last = u;
        let flat = !step.abs().all_above(Pair::splat(1e-7));
        // One division serves all three operators; a flat side is replaced below.
        let per_step = Pair::splat(1.0) / step;
        let mut sum = zero;
        for (lag, w) in self.lag.iter_mut().zip(widths) {
            let r = *w * width;
            let clip = |x: Pair| x.max(zero - r).min(r);
            // Out to the turn and back.
            let from = clip(clip(*lag + beyond) - beyond);
            let to = from + step;
            // The integral of the clip: half the square inside, straight outside.
            let area = |x: Pair| {
                let size = x.abs();
                let inside = size.min(r);
                inside * (size - half * inside)
            };
            let mut mean = (area(to) - area(from)) * per_step;
            if flat {
                mean = step.abs().pick(Pair::splat(1e-7), mean, clip((from + to) * half));
            }
            sum = sum + mean;
            *lag = clip(to);
        }
        sum
    }

    fn flush(&mut self) {
        for lag in &mut self.lag {
            *lag = lag.flush();
        }
        self.last = self.last.flush();
        self.before = self.before.flush();
    }
}

/// Repeatable noise in -1..1 for one side at one song sample.
#[inline]
fn grain(frame: i64, side: usize) -> f64 {
    let mut z = (frame as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (side as u64 + 1).wrapping_mul(0xD1B5_4A32_D192_ED03);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    (z >> 11) as f64 / (1u64 << 52) as f64 - 1.0
}

impl Tool for Tape {
    fn latency(&self) -> usize {
        over::latency(self.factor) + RESERVE
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if crate::tools::reverb::space::planted::planted(crate::tools::reverb::space::planted::Fault::Leftover) {
            return;
        }
        for s in &mut self.side {
            s.up.reset();
            s.down.reset();
        }
        for f in [&mut self.pre, &mut self.air, &mut self.de, &mut self.low_cut, &mut self.bump, &mut self.top] {
            f.clear();
        }
        self.level = Pair::splat(0.0);
        self.plays = [Pair::splat(0.0); PLAYS];
        if let Some(f) = &mut self.fine {
            *f = Fine::new();
        }
        self.last = Pair::splat(0.0);
        self.line = [[0.0; 2]; LINE];
        self.at = 0;
    }
    fn update(&mut self, p: &Params) {
        let tuning = TUNINGS[(p.get(TUNING) as usize).min(2)];
        let (lift, corner, bump_hz, top_hz) = SPEEDS[(p.get(SPEED) as usize).min(2)];
        let bias = p.get(BIAS);
        let under = (-bias).max(0.0);
        let over_bias = bias.max(0.0);
        let lift = lift + tuning.emphasis;
        let mut f = Svf::default();
        f.set_high_shelf(corner, lift);
        self.pre.tune(&f);
        f.set_high_shelf(corner, -lift);
        self.de.tune(&f);
        // Under-bias leaves the top brighter, over-bias darker.
        self.air_on = under > 0.0;
        f.set_high_shelf(9000.0, 2.0 * under);
        self.air.tune(&f);
        self.sat = Sat { low: (tuning.low_side - 0.08 * under).max(0.5) };
        self.memory = (tuning.memory * (1.0 + under) * (1.0 - 0.6 * over_bias)).min(0.9);
        f.set_high_pass(bump_hz / 3.0, core::f64::consts::FRAC_1_SQRT_2);
        self.low_cut.tune(&f);
        f.set_peak(bump_hz, 1.1, p.get(BUMP));
        self.bump.tune(&f);
        let top = top_hz * pow(2.0, 1.0 - 2.0 * p.get(TOP)) * (1.0 - 0.35 * over_bias);
        f.set_low_pass(top.min(21000.0), 0.6);
        self.top.tune(&f);
        let hiss = p.get(HISS);
        self.hiss = if hiss > 0.0 { db_to_lin(-84.0 + 30.0 * hiss) } else { 0.0 };
        self.wow = p.get(WOW);
        self.input = db_to_lin(p.get(INPUT));
    }
    fn process(&mut self, io: &mut Io) {
        let input = Pair::splat(self.input);
        let (rise, fall) = (Pair::splat(self.rise), Pair::splat(self.fall));
        let memory = Pair::splat(self.memory / PLAYS as f64);
        let widths = WIDTHS.map(Pair::splat);
        let near = Pair::splat(1e-3);
        let sat = self.sat;
        for i in 0..io.len() {
            let drive = gain_fast(io.ramp(DRIVE, i));
            let back = 1.0 / drive;
            let drive = Pair::splat(drive);
            let x = self.pre.tick(Pair::new(io.left[i] as f64, io.right[i] as f64) * input) * drive;
            let size = x.abs();
            let rate = size.pick(self.level, rise, fall);
            self.level = (self.level + rate * (size - self.level)).flush();
            let level = self.level.min(Pair::splat(1.5));
            let width = level * level.min(Pair::splat(1.0));

            let [a, b] = x.get();
            let mut up = [[0.0; over::MAX]; 2];
            self.side[0].up.tick(a, &mut up[0]);
            self.side[1].up.tick(b, &mut up[1]);
            let mut down = [[0.0; over::MAX]; 2];
            let mut last = self.last;
            let mut area = sat.integral(last);
            for j in 0..self.factor {
                let u = Pair::new(up[0][j], up[1][j]);
                let lag = match &mut self.fine {
                    Some(f) => f.step(u, &widths, width),
                    None => {
                        let mut lag = Pair::splat(0.0);
                        for k in 0..PLAYS {
                            let r = widths[k] * width;
                            self.plays[k] = self.plays[k].max(u - r).min(u + r);
                            lag = lag + (u - self.plays[k]);
                        }
                        lag
                    }
                };
                let v = u - memory * lag;
                let step = v - last;
                let next = sat.integral(v);
                let size = step.abs();
                let mut y = (next - area) / step;
                if !size.all_above(near) {
                    y = size.pick(near, y, sat.value((v + last) * Pair::splat(0.5)));
                }
                [down[0][j], down[1][j]] = y.get();
                last = v;
                area = next;
            }
            self.last = last.flush();
            let y = Pair::new(self.side[0].down.tick(&mut down[0]), self.side[1].down.tick(&mut down[1]));

            let mut y = self.de.tick(y * Pair::splat(back));
            if self.air_on {
                y = self.air.tick(y);
            }
            y = self.top.tick(self.bump.tick(self.low_cut.tick(y)));
            let mut y = y.get();
            let frame = io.frame + i as i64;
            if self.hiss > 0.0 {
                for c in 0..2 {
                    y[c] += (grain(frame, c) - grain(frame - 1, c)) * self.hiss;
                }
            }
            self.line[self.at] = y;
            let wander = if self.wow > 0.0 {
                self.wow * (13.0 * turn(frame, 0.55) + 4.0 * turn(frame, 1.31) + 0.35 * turn(frame, 9.2))
            } else {
                0.0
            };
            let back_by = RESERVE as f64 + wander;
            let whole = back_by as usize;
            let part = back_by - whole as f64;
            let read = |d: usize, c: usize| self.line[(self.at + LINE - d) % LINE][c];
            let out = [0, 1].map(|c| {
                if part == 0.0 {
                    return read(whole, c);
                }
                let (a, b, cc, d) = (read(whole - 1, c), read(whole, c), read(whole + 1, c), read(whole + 2, c));
                let c1 = 0.5 * (cc - a);
                let c2 = a - 2.5 * b + 2.0 * cc - 0.5 * d;
                let c3 = 0.5 * (d - a) + 1.5 * (b - cc);
                ((c3 * part + c2) * part + c1) * part + b
            });
            io.left[i] = out[0] as f32;
            io.right[i] = out[1] as f32;
            self.at = (self.at + 1) % LINE;
        }
        if let Some(f) = &mut self.fine {
            f.flush();
        }
        #[cfg(test)]
        crate::tools::reverb::space::planted::spoil(io);
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    build(params, false, FACTOR)
}

fn make_fine(params: &Params) -> Box<dyn Tool> {
    build(params, true, if params.get(CONTROLS.len()) as usize == 1 { FINEST } else { FACTOR })
}

fn build(params: &Params, fine: bool, factor: usize) -> Box<dyn Tool> {
    let side = || Side { up: Upsampler::new(factor), down: Downsampler::new(factor) };
    let mut t = Tape {
        factor,
        side: [side(), side()],
        pre: PairSvf::default(),
        air: PairSvf::default(),
        de: PairSvf::default(),
        low_cut: PairSvf::default(),
        bump: PairSvf::default(),
        top: PairSvf::default(),
        level: Pair::splat(0.0),
        rise: time_coef(0.5, RATE),
        fall: time_coef(60.0, RATE),
        plays: [Pair::splat(0.0); PLAYS],
        fine: fine.then(Fine::new),
        last: Pair::splat(0.0),
        line: [[0.0; 2]; LINE],
        sat: Sat { low: 1.0 },
        memory: 0.0,
        air_on: false,
        at: 0,
        hiss: 0.0,
        wow: 0.0,
        input: 1.0,
    };
    t.update(params);
    Box::new(t)
}

const _: () = assert!(LINE > RESERVE + 20);

pub const DEFS: &[Def] = &[Def {
    kind: "paw:tape",
    version: 1,
    label: "Tape",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &[],
    auto: Auto::LEVEL,
    make,
}, Def {
    kind: "paw:tape",
    version: 2,
    label: "Tape",
    status: Status::Ready,
    controls: CONTROLS_2,
    groups: &[],
    key: false,
    meters: &[],
    auto: Auto::LEVEL,
    make: make_fine,
}];
