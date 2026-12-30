//! `paw:transient`: raises or lowers the start of each sound and what rings after
//! it, whole or in up to three bands, at any input level.
//!
//! The detector follows envelopes in decibels (D. Giannoulis, M. Massberg and
//! J. Reiss, "Digital dynamic range compressor design, a tutorial and analysis",
//! JAES 60(6), 2012) and reads the difference between a fast and a slow one, the
//! envelope-difference method (U. Zoelzer, ed., "DAFX", 2nd ed., 2011, chapter
//! on dynamics). A difference does not change when the whole signal is made
//! louder or quieter, so neither does the tool.
//!
//! Bands are read through fourth-order Linkwitz-Riley filters (S. Linkwitz,
//! JAES 24(1), 1976) and changed with shelves that are exactly flat at 0 dB (see
//! `shape_dsp.rs`), so the parts always add back to the input.

#[path = "shape_dsp.rs"]
pub mod dsp;

use dsp::{twice, warp, Coef, Hold, Pair, Svf};

use crate::math::{db_fast, gain_fast, time_coef};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, RATE};

const PUNCH: usize = 0;
const ATTACK_DB: usize = 1;
const SUSTAIN_DB: usize = 2;
const ATTACK_MS: usize = 3;
const SUSTAIN_MS: usize = 4;
const SYNC: usize = 5;
const SHAPE: usize = 6;
const BANDS: usize = 7;
const SPLIT_LOW: usize = 8;
const SPLIT_HIGH: usize = 9;
const BAND: usize = 10;
const GUARD: usize = 16;
const LISTEN: usize = 17;

/// What one unit of `punch` adds to the attack and takes from the sustain, in dB.
const PUNCH_ATTACK: f64 = 0.12;
const PUNCH_SUSTAIN: f64 = 0.06;
/// A difference of envelopes this large counts as fully an attack or a tail.
const FULL_DB: f64 = 12.0;
/// No envelope difference is read beyond this, so silence before a hit does not
/// make a quiet hit differ from a loud one.
const REACH_DB: f64 = 30.0;
const FLOOR_DB: f64 = -160.0;
/// A band this far under the whole sound counts as empty, so what a split lets
/// through does not make a quiet passage differ from a loud one.
const BAND_FLOOR: f64 = 0.001;
/// Quarter notes per sync choice after "off".
const NOTES: [f64; 4] = [0.125, 0.25, 0.5, 1.0];
const CEILING_DB: f64 = -0.1;
/// The envelopes move once in this many samples (83 microseconds), on the grid
/// of the song position, and the gain moves evenly in between.
const STEP: i64 = 4;
/// The peak holds work in blocks of 1 ms of the song position.
const HOLD: i64 = 48;

const CONTROLS: &[Control] = &[
    Control::linear("punch", "Punch", "%", -100.0, 100.0, 0.0, 1.0, "One control for both: up makes hits stand out, down softens them and lifts the tail."),
    Control::linear("attack_db", "Attack", "dB", -24.0, 24.0, 0.0, 0.1, "Turns the start of each sound up or down."),
    Control::linear("sustain_db", "Sustain", "dB", -24.0, 24.0, 0.0, 0.1, "Turns what rings after each hit up or down."),
    Control::log("attack_ms", "Attack length", "ms", 1.0, 100.0, 20.0, 0.1, "How long the start of a sound counts as its attack."),
    Control::log("sustain_ms", "Sustain length", "ms", 20.0, 2000.0, 200.0, 1.0, "How long the tail of a sound counts as its sustain."),
    Control::choice("sustain_sync", "Sustain in beats", &["off", "1/32", "1/16", "1/8", "1/4"], 0, "Sets the sustain length from the song's tempo instead of milliseconds."),
    Control::choice("shape", "Shape", &["tight", "natural", "smooth"], 1, "How sharply the gain moves."),
    Control::choice("bands", "Bands", &["1", "2", "3"], 0, "Works on the whole sound, or separately on two or three ranges.").structural(),
    Control::log("split_low_hz", "Low split", "Hz", 40.0, 1000.0, 150.0, 1.0, "Where the low range ends, with two or three bands."),
    Control::log("split_high_hz", "High split", "Hz", 1000.0, 16000.0, 5000.0, 1.0, "Where the high range starts, with three bands."),
    Control::linear("low_attack_db", "Low attack", "dB", -24.0, 24.0, 0.0, 0.1, "Added to Attack in the low range."),
    Control::linear("low_sustain_db", "Low sustain", "dB", -24.0, 24.0, 0.0, 0.1, "Added to Sustain in the low range."),
    Control::linear("mid_attack_db", "Mid attack", "dB", -24.0, 24.0, 0.0, 0.1, "Added to Attack in the middle range, with three bands."),
    Control::linear("mid_sustain_db", "Mid sustain", "dB", -24.0, 24.0, 0.0, 0.1, "Added to Sustain in the middle range, with three bands."),
    Control::linear("high_attack_db", "High attack", "dB", -24.0, 24.0, 0.0, 0.1, "Added to Attack in the upper range."),
    Control::linear("high_sustain_db", "High sustain", "dB", -24.0, 24.0, 0.0, 0.1, "Added to Sustain in the upper range."),
    Control::switch("clip_guard", "Clip guard", false, "Holds boosted peaks just under full level."),
    Control::choice("listen", "Listen", &["off", "difference"], 0, "Hear only what the tool adds or takes away. Turn auto level off to hear true levels.").fixed(),
];

#[derive(Clone, Copy)]
struct Follow {
    hold: Hold,
    /// Jumps to the level, falls by 20 dB per 20 ms.
    fast: f64,
    /// Rises at the attack length, falls like `fast`.
    slow: f64,
    /// Jumps to the level, falls by 20 dB per 30 ms.
    quick: f64,
    /// Jumps to the level, falls by 5 dB per sustain length.
    long: f64,
    gain: f64,
    /// Loudest sample since the envelopes last moved.
    since: f64,
    /// The linear gain in use and its change per sample.
    now: f64,
    step: f64,
}

impl Follow {
    const EMPTY: Follow = Follow { hold: Hold::new(), fast: FLOOR_DB, slow: FLOOR_DB, quick: FLOOR_DB, long: FLOOR_DB, gain: 0.0, since: 0.0, now: 1.0, step: 0.0 };

    /// Nothing is left, and more silence would change nothing.
    fn quiet(&self) -> bool {
        [self.fast, self.slow, self.quick, self.long].iter().all(|&v| v <= FLOOR_DB) && self.gain == 0.0 && self.now == 1.0 && self.step == 0.0 && self.since == 0.0 && self.hold.empty()
    }
}

#[derive(Clone, Copy)]
struct Times {
    fast_fall: f64,
    rise: f64,
    quick_fall: f64,
    long_fall: f64,
    smooth: f64,
}

impl Follow {
    /// The gain in dB for one sample of `level` (absolute value).
    fn tick(&mut self, level: f64, block_ends: bool, t: &Times, attack: f64, sustain: f64) -> f64 {
        let e = db_fast(self.hold.tick(level, block_ends).max(1e-8)).max(FLOOR_DB);
        self.fast = e.max(self.fast - t.fast_fall);
        self.slow = if e > self.slow { self.slow + t.rise * (e - self.slow) } else { e.max(self.slow - t.fast_fall) };
        self.slow = self.slow.max(self.fast - REACH_DB);
        self.long = e.max(self.long - t.long_fall);
        self.quick = e.max(self.quick - t.quick_fall).max(self.long - REACH_DB);
        let a = ((self.fast - self.slow) / FULL_DB).clamp(0.0, 1.0);
        let s = ((self.long - self.quick) / FULL_DB).clamp(0.0, 1.0);
        let want = attack * a + sustain * s;
        self.gain += t.smooth * (want - self.gain);
        if want == 0.0 && self.gain.abs() < 1e-6 {
            self.gain = 0.0;
        }
        self.gain
    }

    /// Takes one sample's level and gives the linear gain for that sample.
    #[inline(always)]
    fn gain(&mut self, level: f64, at: i64, t: &Times, set: (f64, f64)) -> f64 {
        self.since = self.since.max(level);
        if at & (STEP - 1) == STEP - 1 {
            let level = self.since;
            self.since = 0.0;
            let next = gain_fast(self.tick(level, at.rem_euclid(HOLD) == HOLD - 1, t, set.0, set.1));
            if (next - self.now).abs() < 1e-12 {
                (self.now, self.step) = (next, 0.0);
            } else {
                self.step = (next - self.now) / STEP as f64;
            }
        }
        self.now += self.step;
        self.now
    }
}

/// The attack side of the detector on its own, at the lengths a new
/// `paw:transient` has: how much of each sample is the start of a sound, from 0
/// to 1. The core uses it for the scopes "attack" and "sustain" of any tool.
pub struct Attack {
    follow: Follow,
    times: Times,
    /// The weight in use and its change per sample.
    now: f64,
    step: f64,
}

impl Attack {
    pub fn new() -> Attack {
        let rate = RATE / STEP as f64;
        let times = Times { fast_fall: per_step(20.0, 20.0), rise: time_coef(20.0, rate), quick_fall: per_step(20.0, 30.0), long_fall: per_step(5.0, 200.0), smooth: time_coef(1.0, rate) };
        Attack { follow: Follow::EMPTY, times, now: 0.0, step: 0.0 }
    }

    pub fn reset(&mut self) {
        (self.follow, self.now, self.step) = (Follow::EMPTY, 0.0, 0.0);
    }

    /// Nothing is left, and more silence would give weights of 0.
    pub fn still(&self) -> bool {
        let f = &self.follow;
        f.fast <= FLOOR_DB && f.slow <= FLOOR_DB && f.gain == 0.0 && self.now == 0.0 && self.step == 0.0 && f.since == 0.0 && f.hold.empty()
    }

    /// Takes the level (the louder side's absolute value) of the sample at song
    /// position `at`.
    #[inline(always)]
    pub fn weight(&mut self, level: f64, at: i64) -> f64 {
        let f = &mut self.follow;
        f.since = f.since.max(level);
        if at & (STEP - 1) == STEP - 1 {
            let level = core::mem::take(&mut f.since);
            let next = f.tick(level, at.rem_euclid(HOLD) == HOLD - 1, &self.times, 1.0, 0.0);
            if (next - self.now).abs() < 1e-12 {
                (self.now, self.step) = (next, 0.0);
            } else {
                self.step = (next - self.now) / STEP as f64;
            }
        }
        self.now += self.step;
        self.now.clamp(0.0, 1.0)
    }
}

/// Detector filters for two or three ranges.
#[derive(Default)]
struct Ranges {
    low: [Svf; 2],
    mid: [Svf; 2],
    high: [Svf; 2],
}

/// Filters and their coefficients for the two splits.
struct Split {
    low: Coef,
    under_high: Coef,
    over_low: Coef,
    high: Coef,
    detect: Ranges,
    shelves: [Svf; 2],
    /// The shelves' current coefficients and the dB they are set to, renewed
    /// every 16 samples.
    shelf: [Coef; 2],
    shelf_db: [f64; 2],
}

impl Split {
    fn new() -> Split {
        let g = warp(1000.0);
        Split { low: Coef::low(g), under_high: Coef::low(g), over_low: Coef::high(g), high: Coef::high(g), detect: Ranges::default(), shelves: Default::default(), shelf: [Coef::low(g); 2], shelf_db: [f64::NAN; 2] }
    }
    fn clear(&mut self, splits_g: [f64; 2]) {
        self.detect = Ranges::default();
        self.shelves = Default::default();
        self.shelf = [Coef::low_shelf(splits_g[0], 0.0), Coef::high_shelf(splits_g[1], 0.0)];
        self.shelf_db = [0.0; 2];
    }
    fn settle(&mut self) {
        for f in self.detect.low.iter_mut().chain(&mut self.detect.mid).chain(&mut self.detect.high).chain(&mut self.shelves) {
            f.settle();
        }
    }
    fn quiet(&self) -> bool {
        self.shelf_db == [0.0; 2] && self.detect.low.iter().chain(&self.detect.mid).chain(&self.detect.high).chain(&self.shelves).all(Svf::quiet)
    }
}

struct Transient {
    bands: usize,
    /// Detector per band, lowest first.
    follow: [Follow; 3],
    split: Option<Box<Split>>,
    guard: f64,
    guard_hold: Hold,
    times: Times,
    /// Attack and sustain in dB per band.
    set: [(f64, f64); 3],
    splits_g: [f64; 2],
}

fn per_step(db_per: f64, ms: f64) -> f64 {
    db_per * STEP as f64 / (ms * 1e-3 * RATE)
}

impl Transient {
    fn settings(&mut self, p: &Params, quarter: f64) {
        let note = p.get(SYNC) as usize;
        let sustain_ms = if note == 0 { p.get(SUSTAIN_MS) } else { (NOTES[note - 1] * quarter * 1000.0 / RATE).clamp(20.0, 2000.0) };
        let smooth_ms = [0.2, 1.0, 4.0][p.get(SHAPE) as usize];
        let rate = RATE / STEP as f64;
        self.times = Times {
            fast_fall: per_step(20.0, 20.0),
            rise: time_coef(p.get(ATTACK_MS), rate),
            quick_fall: per_step(20.0, 30.0),
            long_fall: per_step(5.0, sustain_ms),
            smooth: time_coef(smooth_ms, rate),
        };
        let attack = p.get(ATTACK_DB) + PUNCH_ATTACK * p.get(PUNCH);
        let sustain = p.get(SUSTAIN_DB) - PUNCH_SUSTAIN * p.get(PUNCH);
        // Offsets are low, mid, high; with two bands the upper one is "high".
        let offsets: [usize; 3] = match self.bands {
            2 => [0, 2, 2],
            _ => [0, 1, 2],
        };
        for b in 0..3 {
            let (mut a, mut s) = (attack, sustain);
            if self.bands > 1 {
                a += p.get(BAND + 2 * offsets[b]);
                s += p.get(BAND + 2 * offsets[b] + 1);
            }
            self.set[b] = (a.clamp(-30.0, 30.0), s.clamp(-30.0, 30.0));
        }
        self.splits_g = [warp(p.get(SPLIT_LOW)), warp(p.get(SPLIT_HIGH))];
        if let Some(split) = &mut self.split {
            // The frequencies may have moved: the shelves are set again.
            split.shelf_db = [f64::NAN; 2];
            let [lo, hi] = self.splits_g;
            (split.low, split.over_low) = (Coef::low(lo), Coef::high(lo));
            (split.under_high, split.high) = (Coef::low(hi), Coef::high(hi));
            if self.bands == 2 {
                split.high = Coef::high(lo);
            }
        }
    }
}

impl Transient {
    /// Nothing is left, and more silence would change nothing.
    fn at_rest(&self) -> bool {
        self.follow.iter().all(Follow::quiet) && self.split.as_ref().is_none_or(|s| s.quiet()) && self.guard == 1.0 && self.guard_hold.empty()
    }
}

impl Tool for Transient {
    fn settled(&self) -> bool {
        self.at_rest()
    }

    fn reset(&mut self) {
        self.follow = [Follow::EMPTY; 3];
        self.guard = 1.0;
        self.guard_hold = Hold::new();
        if let Some(split) = &mut self.split {
            split.clear(self.splits_g);
        }
    }

    fn update(&mut self, _params: &Params) {
        // Settings need the song's tempo, so `process` reads them.
        self.times.smooth = -1.0;
    }

    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        if self.times.smooth < 0.0 {
            self.settings(io.params, io.quarter);
        }
        let silent = io.left.iter().chain(io.right.iter()).all(|&v| v == 0.0);
        if silent && self.at_rest() {
            io.meters.fill(0.0);
            return;
        }
        let listen = io.params.get(LISTEN) >= 0.5;
        let guard_on = io.params.get(GUARD) >= 0.5;
        let ceiling = gain_fast(CEILING_DB);
        let t = self.times;
        for i in 0..n {
            let dry = [io.left[i] as f64, io.right[i] as f64];
            let peak = dry[0].abs().max(dry[1].abs());
            let mut y;
            if let Some(split) = &mut self.split {
                let x = Pair::new(dry[0], dry[1]);
                let d = &mut split.detect;
                let low = twice(&mut d.low, &split.low, x).peak();
                let high = twice(&mut d.high, &split.high, x).peak();
                let floor = peak * BAND_FLOOR;
                let at = io.frame + i as i64;
                let mut k = 1.0;
                if self.bands == 3 {
                    let mid = d.mid[0].tick(&split.over_low, x);
                    let mid = d.mid[1].tick(&split.under_high, mid).peak();
                    for (b, level) in [low, mid, high].into_iter().enumerate() {
                        let g = self.follow[b].gain(level.max(floor), at, &t, self.set[b]);
                        if b == 1 {
                            k = g;
                        }
                    }
                } else {
                    for (b, level) in [low, high].into_iter().enumerate() {
                        let g = self.follow[b].gain(level.max(floor), at, &t, self.set[b]);
                        if b == 1 {
                            k = g;
                        }
                    }
                }
                // The range the shelves leave alone takes the overall gain.
                if at & 15 == 0 {
                    let base = self.follow[1].gain;
                    let low = self.follow[0].gain - base;
                    let high = if self.bands == 3 { self.follow[2].gain - base } else { 0.0 };
                    if low != split.shelf_db[0] {
                        split.shelf[0] = Coef::low_shelf(self.splits_g[0], low);
                    }
                    if high != split.shelf_db[1] {
                        split.shelf[1] = Coef::high_shelf(self.splits_g[1], high);
                    }
                    split.shelf_db = [low, high];
                }
                let mut wet = split.shelves[0].tick(&split.shelf[0], x);
                if self.bands == 3 {
                    wet = split.shelves[1].tick(&split.shelf[1], wet);
                }
                let [l, r] = wet.get();
                y = [l * k, r * k];
                // On the song's grid, so host blocks do not change when tiny
                // values are dropped.
                if at & 15 == 15 {
                    split.settle();
                }
            } else {
                let k = self.follow[0].gain(peak, io.frame + i as i64, &t, self.set[0]);
                y = [dry[0] * k, dry[1] * k];
            }
            // The guard keeps a gain that only moves once a cycle, so it turns
            // the peak down without bending the wave.
            if guard_on {
                let held = self.guard_hold.tick(y[0].abs().max(y[1].abs()), (io.frame + i as i64).rem_euclid(HOLD) == HOLD - 1);
                let want = if held > ceiling { ceiling / held } else { 1.0 };
                self.guard = if want < self.guard { want } else { (self.guard + (want - self.guard) * 2.6e-4).min(1.0) };
                if self.guard > 0.99999 {
                    self.guard = 1.0;
                }
                y = [y[0] * self.guard, y[1] * self.guard];
            } else {
                self.guard = 1.0;
                self.guard_hold = Hold::new();
            }
            if listen {
                y = [y[0] - dry[0], y[1] - dry[1]];
            }
            io.left[i] = y[0] as f32;
            io.right[i] = y[1] as f32;
        }
        for b in 0..3 {
            io.meters[b] = if b < self.bands { self.follow[b].gain as f32 } else { 0.0 };
        }
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let bands = params.get(BANDS) as usize + 1;
    let split = (bands > 1).then(|| Box::new(Split::new()));
    let times = Times { fast_fall: 0.0, rise: 1.0, quick_fall: 0.0, long_fall: 0.0, smooth: -1.0 };
    let mut t = Transient { bands, follow: [Follow::EMPTY; 3], split, guard: 1.0, guard_hold: Hold::new(), times, set: [(0.0, 0.0); 3], splits_g: [0.0; 2] };
    t.update(params);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:transient",
    version: 1,
    label: "Attack and sustain",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["gain_db", "mid_gain_db", "high_gain_db"],
    auto: Auto::LEVEL,
    make,
}];
