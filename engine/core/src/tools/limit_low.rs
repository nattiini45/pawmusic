//! The last stage of `paw:limit` version 4, which keeps low notes clean. A gain
//! that moves within one wave of a low note distorts it, so the gain is held
//! and then moves in two straight runs (after the program-dependent hold of
//! Zölzer, "Digital Audio Signal Processing", ch. 4).
//!
//! - **shave**: the gain follows the level that lasts, the second highest of the
//!   last thirty 1 ms peaks, and lets a single hit stand up to 3 dB over; a soft
//!   knee rounds that off at eight times the sample rate. Only what the knee
//!   changes is resampled, so everything under it passes exactly.
//! - **hold**: the gain alone does it, keeping every peak under the ceiling.
//! - **apart**: below 140 Hz is limited slowly on its own gain, the rest quickly
//!   on another, so a kick ducks the rest less.
//!
//! A second, short gain stage catches what is left between the samples.

use super::super::dsp::{Delay, Detector, Envelope, Release};
use super::super::wide_kernel;
use crate::math::{db_fast, exp, gain_fast};
use crate::tool::RATE;
use crate::tools::drive::over::{self, Downsampler, Lane, Upsampler, F2};

/// Lookahead and release of the short last stage.
const GUARD: usize = 72;
const GUARD_RELEASE_MS: f64 = 40.0;
/// 1 ms, and how many of them say what lasts.
const BLOCK: usize = 48;
const BLOCKS: usize = 30;
/// How far a single hit may stand over the ceiling before the gain takes it.
const OVER_DB: f64 = 3.0;
/// Where the knee begins, under the ceiling.
const KNEE_BELOW_DB: f64 = 0.3;
const FACTOR: usize = 8;
/// The crossover of `apart`.
pub const SPLIT_HZ: f64 = 140.0;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Method {
    Shave,
    Hold,
    Apart,
}

impl Method {
    pub fn from_choice(value: f64) -> Method {
        match value as usize {
            1 => Method::Hold,
            2 => Method::Apart,
            _ => Method::Shave,
        }
    }

    /// Delay from a sample to the gain that belongs to it, the detector aside.
    fn waits(self, look: usize) -> usize {
        if self == Method::Shave { 2 * look } else { look }
    }
}

/// Delay of the whole stage.
pub fn latency(method: Method, look: usize, lag: usize) -> usize {
    let knee = if method == Method::Shave { over::latency(FACTOR) } else { 0 };
    lag + method.waits(look) + knee + lag + GUARD
}

/// The gain a peak of `p` needs; `soft` begins gently under the ceiling.
#[inline]
pub fn need(ceiling: f64, soft: bool, knee_db: f64, p: f64) -> f64 {
    if !soft {
        return if p > ceiling { ceiling / p } else { 1.0 };
    }
    if p <= ceiling * 0.794 {
        return 1.0;
    }
    let over = db_fast(p / ceiling);
    if over >= knee_db * 0.5 {
        ceiling / p
    } else if over <= -knee_db * 0.5 {
        1.0
    } else {
        let t = over + knee_db * 0.5;
        gain_fast(-t * t / (2.0 * knee_db))
    }
}

/// The peak side `c` answers to when the sides are not fully linked: between
/// its own and the louder one, by `link` in decibels.
#[inline]
fn between(p: [f64; 2], c: usize, link: f64) -> f64 {
    let linked = p[0].max(p[1]);
    if linked > 0.0 && p[c] > 0.0 { p[c] * gain_fast(link * db_fast(linked / p[c])) } else { link * linked }
}

/// The second highest of the running millisecond and the thirty before it.
#[derive(Clone)]
struct Lasting {
    blocks: [f64; BLOCKS],
    at: usize,
    running: f64,
    count: usize,
    /// The highest and second highest of `blocks`.
    top: [f64; 2],
}

impl Lasting {
    fn new() -> Lasting {
        Lasting { blocks: [0.0; BLOCKS], at: 0, running: 0.0, count: 0, top: [0.0; 2] }
    }
    #[inline]
    fn push(&mut self, p: f64) -> f64 {
        self.running = self.running.max(p);
        let lasts = self.running.min(self.top[0]).max(self.top[1]);
        self.count += 1;
        if self.count == BLOCK {
            self.blocks[self.at] = self.running;
            self.at = (self.at + 1) % BLOCKS;
            (self.running, self.count) = (0.0, 0);
            self.top = self.blocks.iter().fold([0.0; 2], |[a, b], &v| if v > a { [v, a] } else { [a, b.max(v)] });
        }
        lasts
    }
}

/// How hard and how fast, from the controls.
#[derive(Clone, Copy)]
pub struct Law {
    pub ceiling: f64,
    pub soft: bool,
    pub knee_db: f64,
    pub release: Release,
    pub low_release: Release,
    pub high_release: Release,
}

impl Default for Law {
    fn default() -> Law {
        Law { ceiling: 1.0, soft: false, knee_db: 4.0, release: Release::default(), low_release: Release::default(), high_release: Release::default() }
    }
}

impl Law {
    #[inline]
    fn need(&self, p: f64) -> f64 {
        need(self.ceiling, self.soft, self.knee_db, p)
    }
}

/// The gains of one side, or of both when they are linked.
#[derive(Clone)]
struct Gains {
    method: Method,
    lasting: Lasting,
    /// The peak, met again when its lookahead begins (shave).
    then: Delay,
    /// The gain, or under 140 Hz when apart.
    main: Envelope,
    /// Apart only: the need, late enough for the short lookahead above.
    late: Delay,
    high: Envelope,
}

impl Gains {
    fn new(method: Method, look: usize, rise: usize) -> Gains {
        let hold = match method {
            Method::Shave => look * 5 / 2,
            Method::Hold => look * 9 / 5,
            Method::Apart => look * 3,
        };
        let short = GUARD.min(look);
        Gains {
            method,
            lasting: Lasting::new(),
            then: Delay::new(if method == Method::Shave { look } else { 0 }),
            main: Envelope::held(look, hold, rise),
            late: Delay::new(if method == Method::Apart { look - short } else { 0 }),
            high: Envelope::new(short, short + 1),
        }
    }

    fn clear(&mut self) {
        self.lasting = Lasting::new();
        self.then.clear();
        self.main.clear();
        self.late.clear();
        self.high.clear();
    }

    fn copy_from(&mut self, other: &Gains) {
        self.lasting.clone_from(&other.lasting);
        self.then.copy_from(&other.then);
        self.main.copy_from(&other.main);
        self.late.copy_from(&other.late);
        self.high.copy_from(&other.high);
    }

    /// Takes the newest peak; returns the gain below 140 Hz and above it for the
    /// sample `waits` before it. The two are the same unless apart.
    #[inline]
    fn push(&mut self, p: f64, law: &Law) -> [f64; 2] {
        match self.method {
            Method::Shave => {
                let lasts = self.lasting.push(p);
                let then = self.then.tick([p, p])[0];
                let wanted = law.need(lasts.min(then)).min(law.need(then * gain_fast(-OVER_DB)));
                let g = self.main.push(wanted, &law.release);
                [g, g]
            }
            Method::Hold => {
                let g = self.main.push(law.need(p), &law.release);
                [g, g]
            }
            Method::Apart => {
                let wanted = law.need(p);
                let low = self.main.push(wanted, &law.low_release);
                let later = self.late.tick([wanted, wanted]);
                // The delay starts empty; nothing needed yet.
                let later = if later[1] == 0.0 { 1.0 } else { later[0] };
                [low, self.high.push(later, &law.high_release)]
            }
        }
    }
}

/// What leaves for one input sample.
pub struct Out {
    pub sound: [f64; 2],
    /// The smallest gain used.
    pub least: f64,
}

/// What a candidate gain of the loudness pass hears: the sound the detector's
/// answer belongs to, and its part under 140 Hz.
pub struct Heard {
    pub peak: [f64; 2],
    pub sound: [f64; 2],
    pub low: [f64; 2],
}

pub struct Stage {
    method: Method,
    detector: Detector,
    /// The sound, as far back as the detector's answers, then as far as the gain's.
    heard: Delay,
    wait: Delay,
    heard_low: Delay,
    wait_low: Delay,
    sides: [Gains; 2],
    apart: bool,
    up: Upsampler<F2>,
    down: Downsampler<F2>,
    dry: Delay,
    /// Samples the way down still holds something.
    ringing: usize,
    guard_detector: Detector,
    /// One for both sides while they are linked.
    guard: [Envelope; 2],
    guard_release: Release,
    guard_wait: Delay,
}

impl Stage {
    pub fn new(method: Method, look: usize, rise: usize) -> Stage {
        let detector = Detector::new(wide_kernel());
        let lag = detector.lag();
        let low = |n| Delay::new(if method == Method::Apart { n } else { 0 });
        let gains = Gains::new(method, look, rise);
        Stage {
            method,
            heard: Delay::new(lag),
            wait: Delay::new(method.waits(look)),
            heard_low: low(lag),
            wait_low: low(method.waits(look)),
            sides: [gains.clone(), gains],
            apart: false,
            up: Upsampler::new(FACTOR),
            down: Downsampler::new(FACTOR),
            dry: Delay::new(if method == Method::Shave { over::latency(FACTOR) } else { 0 }),
            ringing: 0,
            guard_detector: Detector::new(wide_kernel()),
            guard: [Envelope::new(GUARD, GUARD + 1), Envelope::new(GUARD, GUARD + 1)],
            guard_release: Release { fast: exp(-1.0 / (GUARD_RELEASE_MS * 1e-3 * RATE)), slow_attack: 0.0, slow_release: 0.0 },
            guard_wait: Delay::new(lag + GUARD),
            detector,
        }
    }

    pub fn clear(&mut self) {
        self.detector.clear();
        for d in [&mut self.heard, &mut self.wait, &mut self.heard_low, &mut self.wait_low, &mut self.dry, &mut self.guard_wait] {
            d.clear();
        }
        self.sides.iter_mut().for_each(Gains::clear);
        self.apart = false;
        self.up.reset();
        self.down.reset();
        self.ringing = 0;
        self.guard_detector.clear();
        self.guard.iter_mut().for_each(Envelope::clear);
    }

    pub fn detector_lag(&self) -> usize {
        self.detector.lag()
    }

    /// Under this a peak can change nothing.
    fn quiet_under(&self, law: &Law) -> f64 {
        if law.soft { law.ceiling * 0.794 } else { law.ceiling }
    }

    /// One sample through the stage. `low` is its part under 140 Hz when apart,
    /// `link` how far the sides share one gain, `skip` the level under which the
    /// detector need not answer. Also returns what the detector's answer is for.
    #[inline]
    pub fn tick(&mut self, z: [f64; 2], low: [f64; 2], law: &Law, link: f64, true_peak: bool, skip: Option<f64>) -> (Out, Heard) {
        self.detector.push(z);
        let p = if true_peak { self.detector.peaks(skip.unwrap_or_else(|| self.quiet_under(law))) } else { self.detector.sample_peaks() };
        let heard = Heard { peak: p, sound: self.heard.tick(z), low: self.heard_low.tick(low) };
        let linked = p[0].max(p[1]);
        let apart = link < 1.0;
        if apart && !self.apart {
            let (first, second) = self.sides.split_at_mut(1);
            second[0].copy_from(&first[0]);
            let (first, second) = self.guard.split_at_mut(1);
            second[0].copy_from(&first[0]);
        }
        self.apart = apart;
        let gains = if apart {
            [self.sides[0].push(between(p, 0, link), law), self.sides[1].push(between(p, 1, link), law)]
        } else {
            let both = self.sides[0].push(linked, law);
            [both, both]
        };
        let mut least = gains[0][0].min(gains[0][1]).min(gains[1][0]).min(gains[1][1]);
        let late = self.wait.tick(heard.sound);
        let under = self.wait_low.tick(heard.low);
        let mut y = [0.0; 2];
        for c in 0..2 {
            let [g_low, g] = gains[c];
            y[c] = if self.method == Method::Apart { under[c] * g_low + (late[c] - under[c]) * g } else { late[c] * g };
        }
        if self.method == Method::Shave {
            y = self.round_off(y, law.ceiling, &mut least);
        }
        self.guard_detector.push(y);
        // Four points a sample, as ITU-R BS.1770 reads true peaks: the gains above
        // have held the ceiling at eight, and only what they leave comes here.
        let q = if true_peak { self.guard_detector.peaks_every(law.ceiling, 2) } else { self.guard_detector.sample_peaks() };
        let need = |top: f64| if top > law.ceiling { law.ceiling / top } else { 1.0 };
        let g = if apart {
            [self.guard[0].push(need(between(q, 0, link)), &self.guard_release), self.guard[1].push(need(between(q, 1, link)), &self.guard_release)]
        } else {
            [self.guard[0].push(need(q[0].max(q[1])), &self.guard_release); 2]
        };
        least = least.min(g[0]).min(g[1]);
        let d = self.guard_wait.tick(y);
        (Out { sound: [0, 1].map(|c| if g[c] == 1.0 { d[c] } else { d[c] * g[c] }), least }, heard)
    }

    /// The soft knee under the ceiling, at eight times the sample rate. Only what
    /// it changes comes down again and is added to the untouched sound.
    #[inline]
    fn round_off(&mut self, y: [f64; 2], ceiling: f64, least: &mut f64) -> [f64; 2] {
        let knee = ceiling * gain_fast(-KNEE_BELOW_DB);
        let room = ceiling - knee;
        let mut high = [F2::splat(0.0); over::MAX];
        self.up.tick(F2::new(y[0], y[1]), &mut high);
        let mut changed = false;
        let mut bend = |v: f64| {
            let size = v.abs();
            if size <= knee {
                return 0.0;
            }
            changed = true;
            let kept = knee + room * libm::tanh((size - knee) / room);
            *least = least.min(kept / size);
            if v > 0.0 { kept - size } else { size - kept }
        };
        for v in high.iter_mut().take(FACTOR) {
            *v = F2::new(bend(v.a()), bend(v.b()));
        }
        let dry = self.dry.tick(y);
        if changed {
            // Long enough for the filters down to run empty again.
            self.ringing = 4 * over::latency(FACTOR);
        }
        if self.ringing == 0 {
            return dry;
        }
        self.ringing -= 1;
        let back = self.down.tick(&mut high);
        if self.ringing == 0 {
            self.down.reset();
        }
        [dry[0] + back.a(), dry[1] + back.b()]
    }
}

/// One input gain of the loudness pass: the same gains on its own.
pub struct Trial {
    gains: Gains,
    wait: Delay,
    wait_low: Delay,
}

impl Trial {
    pub fn new(method: Method, look: usize, rise: usize) -> Trial {
        Trial { gains: Gains::new(method, look, rise), wait: Delay::new(method.waits(look)), wait_low: Delay::new(if method == Method::Apart { method.waits(look) } else { 0 }) }
    }

    pub fn clear(&mut self) {
        self.gains.clear();
        self.wait.clear();
        self.wait_low.clear();
    }

    /// `sound` at unity drive with its peak and its part under 140 Hz, played at
    /// `gain`. Returns the sound and what the stage makes of it, at unity drive.
    #[inline]
    pub fn tick(&mut self, peak: f64, sound: [f64; 2], low: [f64; 2], gain: f64, law: &Law) -> ([f64; 2], [f64; 2]) {
        let [g_low, g] = self.gains.push(peak * gain, law);
        let late = self.wait.tick(sound);
        let under = self.wait_low.tick(low);
        let mut after = [0.0f64; 2];
        for c in 0..2 {
            after[c] = if self.gains.method == Method::Apart { under[c] * g_low + (late[c] - under[c]) * g } else { late[c] * g };
            if self.gains.method == Method::Shave {
                // The knee without the oversampling, which does not move the loudness.
                let knee = law.ceiling * gain_fast(-KNEE_BELOW_DB) / gain;
                let room = law.ceiling / gain - knee;
                let size = after[c].abs();
                if size > knee {
                    after[c] *= (knee + room * libm::tanh((size - knee) / room)) / size;
                }
            }
        }
        (late, after)
    }
}
