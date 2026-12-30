//! `paw:width`: how wide a sound is. Width over all and per range, bass in the
//! middle, two ways to widen a mono sound, and bringing wide content back into
//! the middle. Every way of widening only changes the side signal, so the mono
//! sum of `make_stereo` is the input's. At the default settings the sound
//! passes untouched.
//!
//! Ranges split with Linkwitz-Riley crossovers (JAES 1976), applied to middle and
//! side alike so they stay in phase. Widening with all-pass chains after
//! Schroeder ("Natural sounding artificial reverberation", JAES 1962) or with a
//! delayed copy in the side after Lauridsen (1954).

use crate::math::{db_fast, flush};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE, TURNS};
use crate::tools::limit::dsp::{BassMono, Svf};
use crate::tools::multiband::crossover::{Bands, Design, Signal, BANDS as SPLIT_BANDS};

const WIDTH: usize = 0;
const LOW: usize = 1;
const MID: usize = 2;
const HIGH: usize = 3;
const SPLIT_LOW: usize = 4;
const SPLIT_HIGH: usize = 5;
const BASS_MONO: usize = 6;
const MAKE: usize = 7;
const AMOUNT: usize = 8;
const RECOVER: usize = 9;
const MONO_LISTEN: usize = 10;

const CONTROLS: &[Control] = &[
    Control::linear("width_pct", "Width", "%", 0.0, 200.0, 100.0, 1.0, "0 is mono, 100 leaves it, 200 doubles the sides."),
    Control::linear("low_pct", "Low width", "%", 0.0, 200.0, 100.0, 1.0, "Width below the low split."),
    Control::linear("mid_pct", "Middle width", "%", 0.0, 200.0, 100.0, 1.0, "Width between the splits."),
    Control::linear("high_pct", "High width", "%", 0.0, 200.0, 100.0, 1.0, "Width above the high split."),
    Control::log("split_low_hz", "Low split", "Hz", 100.0, 1000.0, 300.0, 1.0, "Where the low range ends."),
    Control::log("split_high_hz", "High split", "Hz", 1500.0, 12000.0, 4000.0, 1.0, "Where the high range starts."),
    Control::linear("bass_mono_hz", "Mono below", "Hz", 0.0, 300.0, 0.0, 1.0, "Puts everything under this frequency in the middle; 0 is off."),
    Control::choice("make_stereo", "Make stereo", &["off", "diffuse", "delayed"], 0, "Gives a mono sound sides: smeared, or a delayed copy. Mono plays it unchanged."),
    Control::linear("amount", "Amount", "", 0.0, 1.0, 0.5, 0.01, "How much side Make stereo adds."),
    Control::linear("recover", "Recover sides", "", 0.0, 1.0, 0.0, 0.01, "Brings wide content into the middle, so it survives mono."),
    Control::switch("mono_listen", "Listen in mono", false, "Plays the mono sum, to check it.").fixed(),
];

const RAMP: f64 = 480.0;
const BANDS: usize = 3;

/// A Schroeder all pass with a whole delay.
struct AllPass {
    line: Vec<f64>,
    at: usize,
    gain: f64,
}

impl AllPass {
    fn new(len: usize, gain: f64) -> AllPass {
        AllPass { line: vec![0.0; len], at: 0, gain }
    }
    #[inline]
    fn tick(&mut self, x: f64) -> f64 {
        let d = self.line[self.at];
        let v = flush(x + self.gain * d);
        self.line[self.at] = v;
        self.at = if self.at + 1 == self.line.len() { 0 } else { self.at + 1 };
        d - self.gain * v
    }
    fn clear(&mut self) {
        self.line.fill(0.0);
        self.at = 0;
    }
}

struct Width {
    /// Version 2: the split always runs, so a range that leaves 100 % does not
    /// have to fade to a sound with another phase.
    always: bool,
    /// How far the split and the narrowing were in at each sample of the piece.
    ran: [[f64; CHUNK]; 2],
    /// See `Tool::unchanged`.
    turns: [(Signal, BassMono); TURNS],
    design: Design,
    signal: Signal,
    diffuse: [AllPass; 3],
    recover_passes: [AllPass; 2],
    delayed: Vec<f64>,
    delayed_at: usize,
    keep_low: Svf,
    bass: BassMono,
    bass_now: f64,
    bass_goal: f64,
    /// Running products for the meters.
    power: [f64; 3],
    weights: [f64; BANDS],
    split_goal: f64,
    split: f64,
    make: usize,
    amount: f64,
    make_now: [f64; 2],
    recover: f64,
    width: f64,
    mono: bool,
    idle: bool,
}

impl Tool for Width {
    fn reset(&mut self) {
        #[cfg(test)]
        if crate::tools::reverb::space::planted::planted(crate::tools::reverb::space::planted::Fault::Leftover) {
            return;
        }
        self.signal.clear();
        self.diffuse.iter_mut().for_each(AllPass::clear);
        self.recover_passes.iter_mut().for_each(AllPass::clear);
        self.delayed.fill(0.0);
        self.delayed_at = 0;
        self.keep_low.clear();
        for (signal, bass) in &mut self.turns {
            signal.clear();
            bass.clear();
        }
        self.power = [0.0; 3];
        self.split = self.split_goal;
        self.bass.clear();
        self.bass_now = self.bass_goal;
        self.make_now = [if self.make == 1 { 1.0 } else { 0.0 }, if self.make == 2 { 1.0 } else { 0.0 }];
    }
    fn update(&mut self, p: &Params) {
        self.width = p.get(WIDTH) / 100.0;
        let [low, mid, high] = [p.get(LOW) / 100.0, p.get(MID) / 100.0, p.get(HIGH) / 100.0];
        let bass = p.get(BASS_MONO);
        let (lo, hi) = (p.get(SPLIT_LOW), p.get(SPLIT_HIGH));
        self.weights = [low, mid, high];
        self.design.set(3, &[lo, hi, 16000.0, 17600.0, 19360.0], 4, false);
        self.split_goal = if low != 1.0 || mid != 1.0 || high != 1.0 || self.always { 1.0 } else { 0.0 };
        self.bass.set(bass.max(20.0));
        self.turns.iter_mut().for_each(|t| t.1.set(bass.max(20.0)));
        self.bass_goal = if bass >= 20.0 { 1.0 } else { 0.0 };
        self.make = p.get(MAKE) as usize;
        self.amount = p.get(AMOUNT);
        self.recover = p.get(RECOVER);
        self.mono = p.get(MONO_LISTEN) >= 0.5;
        self.idle = self.width == 1.0 && self.split_goal == 0.0 && self.bass_goal == 0.0 && (self.make == 0 || self.amount == 0.0) && self.recover == 0.0 && !self.mono;
    }
    fn unchanged(&mut self, slot: usize, piece: &mut [[f32; CHUNK]; 2], n: usize) -> bool {
        // Both sides pass the same filters as the middle and the sides do.
        let (signal, bass) = &mut self.turns[slot];
        let mut x = [[0.0; CHUNK]; 2];
        for c in 0..2 {
            for i in 0..n {
                x[c][i] = piece[c][i] as f64;
            }
        }
        let mut ranges: Bands = [[[0.0; CHUNK]; 2]; SPLIT_BANDS];
        signal.run(&mut self.design, &x, n, &mut ranges);
        let [split, narrowed] = &self.ran;
        for i in 0..n {
            let mut y = [x[0][i], x[1][i]];
            for c in 0..2 {
                let sum: f64 = ranges[..BANDS].iter().map(|r| r[c][i]).sum();
                y[c] += split[i] * (sum - y[c]);
            }
            if narrowed[i] > 0.0 {
                let turned = bass.turn(y);
                for c in 0..2 {
                    y[c] += narrowed[i] * (turned[c] - y[c]);
                }
            }
            piece[0][i] = y[0] as f32;
            piece[1][i] = y[1] as f32;
        }
        true
    }
    fn process(&mut self, io: &mut Io) {
        let decay = 1.0 - 1.0 / (0.3 * RATE);
        let mut ranges: Bands = [[[0.0; CHUNK]; 2]; SPLIT_BANDS];
        if self.split > 0.0 || self.split_goal > 0.0 {
            let n = io.len();
            let mut ms = [[0.0; CHUNK]; 2];
            for i in 0..n {
                let (l, r) = (io.left[i] as f64, io.right[i] as f64);
                ms[0][i] = (l + r) * 0.5;
                ms[1][i] = (l - r) * 0.5;
            }
            self.signal.run(&mut self.design, &ms, n, &mut ranges);
        }
        for i in 0..io.len() {
            let x = [io.left[i] as f64, io.right[i] as f64];
            let m = (x[0] + x[1]) * 0.5;
            let s = (x[0] - x[1]) * 0.5;
            let step = 1.0 / RAMP;
            self.split += (self.split_goal - self.split).clamp(-step, step);
            // The delay lines run even while unused, so turning a control up
            // brings in what was there, not a late jump.
            let mut smeared = m;
            for a in &mut self.diffuse {
                smeared = a.tick(smeared);
            }
            let len = self.delayed.len();
            let late = self.delayed[self.delayed_at];
            self.delayed[self.delayed_at] = m;
            self.delayed_at = (self.delayed_at + 1) % len;
            let (mut mid, mut side) = (m, s);
            if self.split > 0.0 || self.split_goal > 0.0 {
                let (mut a, mut b) = (0.0, 0.0);
                for k in 0..BANDS {
                    a += ranges[k][0][i];
                    b += self.weights[k] * ranges[k][1][i];
                }
                mid += self.split * (a - mid);
                side += self.split * (b - side);
            }
            self.bass_now += (self.bass_goal - self.bass_now).clamp(-step, step);
            self.ran[0][i] = self.split;
            self.ran[1][i] = self.bass_now;
            if self.bass_now > 0.0 || self.bass_goal > 0.0 {
                let [a, b] = self.bass.tick([mid, side]);
                mid += self.bass_now * (a - mid);
                side += self.bass_now * (b - side);
            }
            side *= self.width;
            let want = [if self.make == 1 { 1.0 } else { 0.0 }, if self.make == 2 { 1.0 } else { 0.0 }];
            for k in 0..2 {
                self.make_now[k] += (want[k] - self.make_now[k]).clamp(-step, step);
            }
            // Only what is above the lows is spread, so the bass stays in the middle.
            let spread = self.keep_low.tick(0, self.make_now[0] * smeared + self.make_now[1] * late);
            side += self.amount * spread;
            let mut back = side;
            for a in &mut self.recover_passes {
                back = a.tick(back);
            }
            mid += self.recover * back;
            let out = if self.idle && self.split == 0.0 && self.bass_now == 0.0 && self.make_now == [0.0; 2] {
                x
            } else if self.mono {
                [mid, mid]
            } else {
                [mid + side, mid - side]
            };
            io.left[i] = out[0] as f32;
            io.right[i] = out[1] as f32;
            self.power[0] = flush(self.power[0] * decay + out[0] * out[0]);
            self.power[1] = flush(self.power[1] * decay + out[1] * out[1]);
            self.power[2] = flush(self.power[2] * decay + out[0] * out[1]);
        }
        let [l, r, both] = self.power;
        let norm = (l * r).sqrt();
        io.meters[0] = if norm > 1e-12 { (both / norm) as f32 } else { 1.0 };
        // How much quieter the mono sum is than the two sides.
        let stereo = (l + r) * 0.5;
        let mono = (l + r + 2.0 * both) * 0.25;
        io.meters[1] = if stereo > 1e-12 { (-0.5 * db_fast((mono / stereo).max(1e-6))).max(0.0) as f32 } else { 0.0 };
        #[cfg(test)]
        crate::tools::reverb::space::planted::spoil(io);
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    build(params, false)
}

fn make_2(params: &Params) -> Box<dyn Tool> {
    build(params, true)
}

fn build(params: &Params, always: bool) -> Box<dyn Tool> {
    let design = Design::new(false);
    let signal = Signal::new(&design);
    let mut keep_low = Svf::default();
    keep_low.set_high_pass(200.0, core::f64::consts::FRAC_1_SQRT_2);
    let turns = core::array::from_fn(|_| (Signal::new(&design), BassMono::default()));
    let mut t = Width {
        always,
        ran: [[0.0; CHUNK]; 2],
        turns,
        design,
        signal,
        diffuse: [AllPass::new(142, 0.6), AllPass::new(379, 0.6), AllPass::new(997, 0.55)],
        recover_passes: [AllPass::new(211, 0.5), AllPass::new(563, 0.5)],
        delayed: vec![0.0; (0.011 * RATE) as usize],
        delayed_at: 0,
        keep_low,
        bass: BassMono::default(),
        bass_now: 0.0,
        bass_goal: 0.0,
        power: [0.0; 3],
        weights: [1.0; BANDS],
        split_goal: 0.0,
        split: 0.0,
        make: 0,
        amount: 0.0,
        make_now: [0.0; 2],
        recover: 0.0,
        width: 1.0,
        mono: false,
        idle: true,
    };
    t.update(params);
    t.reset();
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:width",
    version: 1,
    label: "Width",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["correlation", "mono_loss_db"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make,
}, Def {
    kind: "paw:width",
    version: 2,
    label: "Width",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["correlation", "mono_loss_db"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make: make_2,
}];
