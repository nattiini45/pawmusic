//! `paw:low`: the low end of a bus or master. The lows are split off with a
//! Linkwitz-Riley crossover (JAES 1976) and get their own level, attack and
//! sustain, added harmonics and peak control; a second split narrows everything
//! below a frequency to the middle. With every setting at rest the sound passes
//! untouched, sample for sample.
//!
//! Attack and sustain compare a fast and a slow follower of the band's half-wave
//! peaks, so neither depends on the level. The peak control holds the band a set
//! number of dB under its own recent peaks, with a lookahead limiter: the sound
//! runs 12.5 ms behind, long enough to hold half a period of 40 Hz, so the gain
//! follows a decaying note instead of lagging behind it and pulling its body
//! down too. Harmonics come from an off-centre saturating curve over the band at
//! its own level, high-passed so only what is new is added.

use crate::math::{db_fast, db_to_lin, exp, flush, gain_fast, time_coef};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE, TURNS};
use crate::tools::comp::dynamics::PeakEnv;
use crate::tools::limit::dsp::{BassMono, Delay, Envelope, Follower, Release, Svf};
use crate::tools::multiband::crossover::{Bands, Design, Signal, BANDS};

const CUTOFF: usize = 0;
const LEVEL: usize = 1;
const PUNCH: usize = 2;
const SUSTAIN: usize = 3;
const HARMONICS: usize = 4;
const PEAKS: usize = 5;
const STYLE: usize = 6;
const MONO: usize = 7;
const LISTEN: usize = 8;

const CONTROLS: &[Control] = &[
    Control::log("cutoff_hz", "Cutoff", "Hz", 40.0, 300.0, 120.0, 1.0, "Where the low end starts that the other controls work on."),
    Control::linear("level_db", "Weight", "dB", -12.0, 12.0, 0.0, 0.1, "Level of the low end."),
    Control::linear("punch", "Punch", "", -1.0, 1.0, 0.0, 0.01, "More or less attack in the lows, whatever their level."),
    Control::linear("sustain", "Sustain", "", -1.0, 1.0, 0.0, 0.01, "Longer or shorter tails in the lows."),
    Control::linear("harmonics", "Harmonics", "", 0.0, 1.0, 0.0, 0.01, "Adds overtones so the lows are heard on small speakers."),
    Control::linear("peaks_db", "Peaks", "dB", 0.0, 12.0, 0.0, 0.1, "Takes this much off the highest low peaks."),
    Control::choice("peak_style", "Peak style", &["clean", "gritty"], 0, "Clean turns peaks down; gritty rounds them off."),
    Control::linear("mono_below_hz", "Mono below", "Hz", 0.0, 300.0, 0.0, 1.0, "Puts everything under this frequency in the middle; 0 is off."),
    Control::switch("listen_low", "Listen to the lows", false, "Plays only the low band.").fixed(),
];

/// Where on the curve the harmonics are made: off centre, for even ones too.
const BIAS: f64 = 0.45;

#[inline(always)]
fn curve(x: f64) -> f64 {
    x / (1.0 + x * x).sqrt()
}

/// Ramp of switching the split in and out, in samples.
const RAMP: f64 = 480.0;
/// How far the peak control looks ahead, and so the delay of the tool.
pub const LOOK: usize = 600;
/// How fast it lets go.
const PEAK_RELEASE_MS: f64 = 15.0;

struct Low {
    /// Version 2: the split always runs, so a control that leaves rest does
    /// not have to fade to a sound with another phase.
    always: bool,
    /// How far the split and the narrowing were in at each sample of the piece.
    ran: [[f64; CHUNK]; 2],
    /// See `Tool::unchanged`.
    turns: [(Signal, BassMono); TURNS],
    low_split: Design,
    low_signal: Signal,
    /// The same split on the sound that has not been delayed yet.
    ahead_signal: Signal,
    late: Delay,
    limit: Envelope,
    release: Release,
    /// The recent highest peak of the undelayed lows.
    ahead: f64,
    bass: BassMono,
    peak: PeakEnv,
    fast: Follower,
    slow: Follower,
    hold: Follower,
    /// The recent highest peak of the band, the measure of the peak control.
    top: f64,
    /// High pass of the added harmonics.
    added: Svf,
    listen: bool,
    engage: f64,
    goal: f64,
    mono_engage: f64,
    mono_goal: f64,
    level: f64,
    punch: f64,
    sustain: f64,
    harmonics: f64,
    peaks_db: f64,
    peaks_gain: f64,
    top_decay: f64,
    gritty: bool,
}

impl Tool for Low {
    fn latency(&self) -> usize {
        LOOK
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if crate::tools::reverb::space::planted::planted(crate::tools::reverb::space::planted::Fault::Leftover) {
            return;
        }
        self.low_signal.clear();
        self.ahead_signal.clear();
        self.late.clear();
        self.limit.clear();
        self.ahead = 0.0;
        self.bass.clear();
        for (signal, bass) in &mut self.turns {
            signal.clear();
            bass.clear();
        }
        self.peak = PeakEnv::default();
        self.fast.clear();
        self.slow.clear();
        self.hold.clear();
        self.added.clear();
        self.top = 0.0;
        self.engage = self.goal;
        self.mono_engage = self.mono_goal;
    }
    fn update(&mut self, p: &Params) {
        let cut = p.get(CUTOFF);
        self.low_split.set(2, &[cut, 16000.0, 17600.0, 19360.0, 21296.0], 4, false);
        let mono = p.get(MONO);
        self.bass.set(mono.max(20.0));
        self.turns.iter_mut().for_each(|t| t.1.set(mono.max(20.0)));
        self.level = p.get(LEVEL);
        self.punch = p.get(PUNCH);
        self.sustain = p.get(SUSTAIN);
        self.harmonics = p.get(HARMONICS);
        self.peaks_db = p.get(PEAKS);
        self.peaks_gain = db_to_lin(-self.peaks_db);
        self.gritty = p.get(STYLE) >= 0.5;
        self.listen = p.get(LISTEN) >= 0.5;
        self.added.set_high_pass(cut * 1.4, core::f64::consts::FRAC_1_SQRT_2);
        let active = self.listen || self.level != 0.0 || self.punch != 0.0 || self.sustain != 0.0 || self.harmonics > 0.0 || self.peaks_db > 0.0;
        self.goal = if active || self.always { 1.0 } else { 0.0 };
        self.mono_goal = if mono >= 20.0 { 1.0 } else { 0.0 };
    }
    fn unchanged(&mut self, slot: usize, piece: &mut [[f32; CHUNK]; 2], n: usize) -> bool {
        let (signal, bass) = &mut self.turns[slot];
        let mut x = [[0.0; CHUNK]; 2];
        for c in 0..2 {
            for i in 0..n {
                x[c][i] = piece[c][i] as f64;
            }
        }
        let mut split: Bands = [[[0.0; CHUNK]; 2]; BANDS];
        signal.run(&mut self.low_split, &x, n, &mut split);
        let [engaged, narrowed] = &self.ran;
        for i in 0..n {
            let mut y = [x[0][i], x[1][i]];
            for c in 0..2 {
                y[c] += engaged[i] * (split[0][c][i] + split[1][c][i] - y[c]);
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
        let mut shown = -120.0f64;
        let n = io.len();
        let mut now = [[0.0; CHUNK]; 2];
        let mut late = [[0.0; CHUNK]; 2];
        for i in 0..n {
            let x = [io.left[i] as f64, io.right[i] as f64];
            let then = self.late.tick(x);
            for c in 0..2 {
                now[c][i] = x[c];
                late[c][i] = then[c];
            }
        }
        let mut split: Bands = [[[0.0; CHUNK]; 2]; BANDS];
        let mut early: Bands = [[[0.0; CHUNK]; 2]; BANDS];
        if self.engage > 0.0 || self.goal > 0.0 {
            self.low_signal.run(&mut self.low_split, &late, n, &mut split);
            if self.peaks_db > 0.0 && !self.gritty {
                self.ahead_signal.run(&mut self.low_split, &now, n, &mut early);
            }
        }
        for i in 0..n {
            let x = [late[0][i], late[1][i]];
            // The gain for the sound LOOK samples back, from what has arrived since.
            let next = early[0][0][i].abs().max(early[0][1][i].abs());
            self.ahead = flush((self.ahead * self.top_decay).max(next));
            let top = self.ahead * self.peaks_gain;
            let held = self.limit.push(if self.ahead > 1e-6 && next > top { top / next } else { 1.0 }, &self.release);
            let step = 1.0 / RAMP;
            self.engage += (self.goal - self.engage).clamp(-step, step);
            self.mono_engage += (self.mono_goal - self.mono_engage).clamp(-step, step);
            self.ran[0][i] = self.engage;
            self.ran[1][i] = self.mono_engage;
            let mut y = x;
            if self.engage > 0.0 || self.goal > 0.0 {
                let (low, high) = ([split[0][0][i], split[0][1][i]], [split[1][0][i], split[1][1][i]]);
                // The half-wave peak of the louder side, so lows out of phase count too.
                let level = self.peak.tick(if low[0].abs() >= low[1].abs() { low[0] } else { low[1] });
                let fast = self.fast.tick(level).max(1e-6);
                let slow = self.slow.tick(level).max(1e-6);
                let hold = self.hold.tick(level).max(1e-6);
                self.top = flush((self.top * self.top_decay).max(level));
                let mut db = self.level;
                if self.punch != 0.0 {
                    db += self.punch * 0.75 * db_fast(fast / slow).clamp(0.0, 12.0);
                }
                if self.sustain != 0.0 {
                    db += self.sustain * 0.75 * db_fast(hold / fast).clamp(0.0, 12.0);
                }
                let mut band = low;
                if self.gritty && self.peaks_db > 0.0 && self.top > 1e-6 {
                    let ceiling = self.top * self.peaks_gain;
                    for v in &mut band {
                        let u = *v / ceiling;
                        *v = ceiling * u / (1.0 + u * u * u * u).sqrt().sqrt();
                    }
                }
                let gain = gain_fast(db) * held;
                let mut out = [band[0] * gain, band[1] * gain];
                if self.harmonics > 0.0 && self.top > 1e-6 {
                    let lifted = 1.0 + BIAS * BIAS;
                    let slope_at_bias = 1.0 / (lifted * lifted.sqrt());
                    for c in 0..2 {
                        let u = low[c] / self.top;
                        let shaped = (curve(1.4 * u + BIAS) - curve(BIAS)) / (1.4 * slope_at_bias);
                        out[c] += self.harmonics * self.added.tick(c, (shaped - u) * self.top) * gain;
                    }
                }
                let wet = if self.listen { out } else { [out[0] + high[0], out[1] + high[1]] };
                for c in 0..2 {
                    y[c] = x[c] + self.engage * (wet[c] - x[c]);
                }
                shown = shown.max(db_fast(fast));
            }
            // Below the frequency only the middle is kept.
            if self.mono_engage > 0.0 || self.mono_goal > 0.0 {
                let ms = [(y[0] + y[1]) * 0.5, (y[0] - y[1]) * 0.5];
                let [m, s] = self.bass.tick(ms);
                let wet = [m + s, m - s];
                for c in 0..2 {
                    y[c] += self.mono_engage * (wet[c] - y[c]);
                }
            }
            io.left[i] = y[0] as f32;
            io.right[i] = y[1] as f32;
        }
        io.meters[0] = shown as f32;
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
    let low_split = Design::new(false);
    let low_signal = Signal::new(&low_split);
    let ahead_signal = Signal::new(&low_split);
    let turns = core::array::from_fn(|_| (Signal::new(&low_split), BassMono::default()));
    let mut t = Low {
        always,
        ran: [[0.0; CHUNK]; 2],
        turns,
        low_split,
        low_signal,
        ahead_signal,
        late: Delay::new(LOOK),
        limit: Envelope::new(LOOK, LOOK + 1),
        release: Release { fast: exp(-1.0 / (PEAK_RELEASE_MS * 1e-3 * RATE)), slow_attack: 0.0, slow_release: 0.0 },
        ahead: 0.0,
        bass: BassMono::default(),
        peak: PeakEnv::default(),
        fast: Follower::new(2.0, 80.0),
        slow: Follower::new(40.0, 120.0),
        hold: Follower::new(2.0, 400.0),
        top: 0.0,
        added: Svf::default(),
        listen: false,
        engage: 0.0,
        goal: 0.0,
        mono_engage: 0.0,
        mono_goal: 0.0,
        level: 0.0,
        punch: 0.0,
        sustain: 0.0,
        harmonics: 0.0,
        peaks_db: 0.0,
        peaks_gain: 1.0,
        top_decay: 1.0 - time_coef(2000.0, RATE),
        gritty: false,
    };
    t.update(params);
    t.engage = t.goal;
    t.mono_engage = t.mono_goal;
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:low",
    version: 1,
    label: "Low end",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["low_db"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make,
}, Def {
    kind: "paw:low",
    version: 2,
    label: "Low end",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["low_db"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make: make_2,
}];
