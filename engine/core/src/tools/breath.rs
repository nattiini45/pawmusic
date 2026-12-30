//! `paw:breath`: lowers breaths and pops in a voice by a chosen amount and
//! leaves consonants alone, and reports where it found them.
//!
//! Fixed rules on measurements, no trained model. Every 10 ms the voice is read
//! at 16 kHz through a 32 ms window:
//! - periodicity from the autocorrelation of the power spectrum, divided by the
//!   window's own (P. Boersma, "Accurate short-term analysis of the fundamental
//!   frequency and the harmonics-to-noise ratio of a sampled sound", 1993);
//! - spectral flatness (A. Gray and J. Markel, "A spectral-flatness measure for
//!   studying the autocorrelation method of linear prediction of speech
//!   analysis", IEEE TASSP 22(3), 1974);
//! - where its power sits.
//!
//! A breath is a run of unpitched, noise-like frames of at least the shortest
//! length, quieter than the passage, with little of it above 4.5 kHz. That
//! keeps "s", "sh" and "f" (high) and "t", "k", "p" (short) out. A pop is a
//! sudden burst below 120 Hz; only the low range is lowered for it. The tool
//! looks 120 ms ahead, so it decides before a sound plays.

use crate::math::{cos, db_fast, gain_fast, log2_fast, time_coef, PI};
use crate::tool::{Auto, Control, Def, Group, Io, Params, Status, Tool, RATE};
use crate::stft::Fft;
use crate::tools::transient::dsp::{warp, Coef, Pair, Svf};

/// The tool looks this far ahead: 120 ms.
pub const LOOK: usize = 5760;
/// One frame every 10 ms of the song position.
const HOP: i64 = 480;
/// The window in samples at 16 kHz (32 ms).
const WINDOW: usize = 512;
const BIN_HZ: f64 = 16000.0 / WINDOW as f64;
/// The middle of a window lies this far behind the newest sample, at 48 kHz.
const MIDDLE: i64 = 768;
/// Frames between the newest one and the one that describes the sound leaving now.
const AHEAD: i64 = (LOOK as i64 - MIDDLE) / HOP;
/// Frames remembered (a power of two, more than twice the look ahead).
const KEPT: usize = 64;
/// A run may have this many frames that are not breath-like inside it.
const GAP: i64 = 1;

const BREATHY: u8 = 1;
const POP: u8 = 2;
/// Loud and pitched: a vowel.
const VOICED: u8 = 4;

const AMOUNT: usize = 0;
const SENSITIVITY: usize = 1;
const BREATH_DB: usize = 2;
const POP_DB: usize = 3;
const POP_HZ: usize = 4;
const MIN_MS: usize = 5;
const STYLE: usize = 6;
const LISTEN: usize = 7;
const BREATH_MODE: usize = 8;
const BREATH_TO_DB: usize = 9;

const CONTROLS: &[Control] = &[
    Control::linear("amount", "Amount", "%", 0.0, 100.0, 100.0, 1.0, "One control for how far breaths and pops are turned down."),
    Control::linear("sensitivity", "Sensitivity", "%", 0.0, 100.0, 50.0, 1.0, "Higher finds more breaths, including louder ones."),
    Control::linear("breath_db", "Breaths", "dB", 0.0, 48.0, 12.0, 0.1, "How much quieter a breath becomes."),
    Control::linear("pop_db", "Pops", "dB", 0.0, 48.0, 12.0, 0.1, "How much quieter the thump of a pop becomes."),
    Control::log("pop_hz", "Pop range", "Hz", 60.0, 300.0, 150.0, 1.0, "Only sound below this is lowered for a pop, so the consonant stays."),
    Control::linear("min_ms", "Shortest breath", "ms", 40.0, 100.0, 80.0, 1.0, "Shorter noises count as consonants and stay."),
    Control::choice("style", "Edges", &["natural", "hard"], 0, "Natural fades in and out of each breath; hard switches quickly."),
    Control::choice("listen", "Listen", &["off", "removed", "marks"], 0, "Hear what is taken away, or give the marks: left is 1 during a breath, right during a pop.").fixed(),
    Control::choice("breath_mode", "Breaths are", &["lowered by", "brought to"], 0, "Lowered by the same amount each, or brought down to one level against the voice."),
    Control::linear("breath_to_db", "Breath level", "dB", -60.0, -12.0, -36.0, 0.1, "With \"brought to\": where the loudest part of each breath ends, against the voice."),
];

const MARKS: &[Control] = &[
    Control::linear("from_s", "From", "s", 0.0, 36000.0, 0.0, 0.001, "Where the mark starts, in seconds from the start of the song.").fixed(),
    Control::linear("to_s", "To", "s", 0.0, 36000.0, 0.0, 0.001, "Where it ends.").fixed(),
    Control::choice("action", "Do", &["keep", "breath", "pop"], 0, "Keep leaves this stretch as it is; breath or pop lowers it even if it was not found.").fixed(),
];

const GROUPS: &[Group] = &[Group { name: "marks", label: "Marks", max: 512, controls: MARKS, keyed: false }];

struct Breath {
    delay: Vec<[f32; 2]>,
    at: usize,
    /// Silent samples taken in a row, and silent ones heard at 16 kHz.
    silent: usize,
    heard_silent: usize,
    /// Where the last hand mark that lowers something ends, and the position
    /// reached, both in seconds.
    marked_until: f64,
    position: f64,
    /// The voice at 16 kHz, newest last (a ring).
    heard: [f32; WINDOW],
    head: usize,
    pre: Svf,
    pre_coef: Coef,
    fft: Fft,
    window: [f64; WINDOW],
    window_acf: [f64; WINDOW],
    re: [f64; WINDOW],
    im: [f64; WINDOW],
    flags: [u8; KEPT],
    /// The level of each remembered frame, and of the passage's voice.
    levels: [f64; KEPT],
    loud_db: f64,
    /// Newest frame analysed; -1 before the first.
    newest: i64,
    /// Whether the frame leaving now lies in a run that counts as a breath.
    marked: bool,
    /// Loudest recent pitched frame and the low range's usual level, in dB.
    voice_db: f64,
    low_db: f64,
    /// Windows heard since the last reset, up to five.
    warm: u8,
    breath: f64,
    pop: f64,
    low: [Svf; 1],
    shelf: Coef,
    shelf_db: f64,
    breath_cut: f64,
    pop_cut: f64,
    edge_in: f64,
    edge_out: f64,
    pop_hz_g: f64,
    min_frames: i64,
    passage_db: f64,
}

impl Breath {
    /// Nothing is left, more silence would change nothing and no hand mark is
    /// still to come.
    fn quiet(&self) -> bool {
        self.silent >= LOOK
            && self.heard_silent >= WINDOW
            && self.position >= self.marked_until
            && self.breath == 0.0
            && self.pop == 0.0
            && self.breath_cut == 0.0
            && self.pop_cut == 0.0
            && self.shelf_db == 0.0
            && !self.marked
            && self.pre.quiet()
            && self.low[0].quiet()
            && self.flags.iter().all(|&f| f == 0)
    }

    /// Reads one window ending at the newest sample and returns its flags.
    fn analyse(&mut self, sensitivity: f64) -> (u8, f64) {
        let mut energy = 0.0;
        for i in 0..WINDOW {
            let v = self.heard[(self.head + i) % WINDOW] as f64 * self.window[i];
            self.re[i] = v;
            self.im[i] = 0.0;
            energy += v * v;
        }
        // Below -90 dB there is nothing to judge.
        if energy < 1e-9 * WINDOW as f64 {
            return (0, -120.0);
        }
        self.fft.forward(&mut self.re, &mut self.im);
        let half = WINDOW / 2;
        let power: [f64; WINDOW / 2 + 1] = core::array::from_fn(|k| self.re[k] * self.re[k] + self.im[k] * self.im[k]);
        let sum = |from: f64, to: f64| power[(from / BIN_HZ) as usize..=((to / BIN_HZ) as usize).min(half)].iter().sum::<f64>();
        // 0.375 is the mean square of the window.
        let norm = 2.0 / (WINDOW as f64 * WINDOW as f64 * 0.375);
        let total = sum(60.0, 8000.0);
        let level = 0.5 * db_fast((total * norm).max(1e-20));
        let low = sum(20.0, 120.0);
        let low_level = 0.5 * db_fast((low * norm).max(1e-20));
        let high_share = sum(4500.0, 8000.0) / total.max(1e-30);
        let upper = sum(150.0, 8000.0);

        let (a, b) = ((300.0 / BIN_HZ) as usize, (6000.0 / BIN_HZ) as usize);
        let (mut logs, mut plain) = (0.0, 0.0);
        for &p in &power[a..b] {
            logs += log2_fast(p.max(1e-30));
            plain += p;
        }
        let count = (b - a) as f64;
        let flatness = crate::math::exp2_fast(logs / count) / (plain / count).max(1e-30);

        // Autocorrelation: the inverse of the power spectrum, which is real and even.
        for k in 0..WINDOW {
            self.re[k] = power[if k <= half { k } else { WINDOW - k }];
            self.im[k] = 0.0;
        }
        self.fft.forward(&mut self.re, &mut self.im);
        let zero = self.re[0].max(1e-30);
        let mut periodic = 0.0f64;
        // 70 to 450 Hz at 16 kHz.
        for lag in 36..=228 {
            let r = self.re[lag] / zero / self.window_acf[lag];
            periodic = periodic.max(r);
        }

        // The first windows of a sound are half empty, which reads as low
        // thump; they only set the usual level of the low range.
        if self.warm < 5 {
            self.warm += 1;
            self.low_db = low_level;
        }
        let loud = if self.passage_db > -69.0 { self.passage_db } else { self.voice_db };
        self.loud_db = loud;
        let shift = (sensitivity - 50.0) * 0.12;
        let mut flags = 0;
        if periodic > 0.6 && level > loud - 12.0 {
            flags |= VOICED;
        }
        if periodic < 0.5 + (sensitivity - 50.0) * 0.002 && flatness > 0.12 - (sensitivity - 50.0) * 0.001 && high_share < 0.45 && level < loud - 8.0 + shift && level > loud - 45.0 && level > -75.0 {
            flags |= BREATHY;
        }
        // Low range suddenly far above its usual level and most of the sound.
        if low > upper && low_level > self.low_db + 12.0 && low_level > loud - 14.0 {
            flags |= POP;
        }
        if flags & VOICED != 0 {
            self.voice_db = self.voice_db.max(level);
        }
        self.low_db = if low_level > self.low_db { self.low_db + 0.08 * (low_level - self.low_db) } else { self.low_db + 0.02 * (low_level - self.low_db) };
        (flags, level)
    }

    /// The loudest frame heard of the breath around `frame`, or of the frames
    /// next to it where a hand mark says there is one.
    fn loudest(&self, frame: i64) -> f64 {
        let mut most = -120.0f64;
        for step in [-1i64, 1] {
            let (mut k, mut gap) = (frame, 0);
            while (k - frame).abs() < KEPT as i64 / 2 && k >= 0 && k <= self.newest {
                if self.flag(k) & BREATHY != 0 {
                    most = most.max(self.levels[k as usize % KEPT]);
                    gap = 0;
                } else {
                    gap += 1;
                    if gap > GAP || self.flag(k) & VOICED != 0 {
                        break;
                    }
                }
                k += step;
            }
        }
        if most > -120.0 {
            return most;
        }
        (frame - 2..=frame + 2).filter(|&k| k >= 0 && k <= self.newest).fold(most, |m, k| m.max(self.levels[k as usize % KEPT]))
    }

    fn flag(&self, frame: i64) -> u8 {
        if frame < 0 || frame > self.newest || self.newest - frame >= KEPT as i64 { 0 } else { self.flags[frame as usize % KEPT] }
    }

    /// Whether `frame` belongs to a breath, judged from what has been heard.
    fn in_breath(&mut self, frame: i64) -> bool {
        if self.flag(frame) & BREATHY == 0 {
            // A single odd frame inside a breath stays in it.
            let inside = self.marked && self.flag(frame + 1) & BREATHY != 0 && self.flag(frame) & VOICED == 0;
            return inside;
        }
        if self.marked {
            return true;
        }
        let reach = |from: i64, step: i64| {
            let (mut last, mut k, mut gap) = (from, from + step, 0);
            while (k - frame).abs() < KEPT as i64 / 2 && k >= 0 && k <= self.newest {
                if self.flag(k) & BREATHY != 0 {
                    last = k;
                    gap = 0;
                } else {
                    gap += 1;
                    if gap > GAP || self.flag(k) & VOICED != 0 {
                        break;
                    }
                }
                k += step;
            }
            last
        };
        let (first, last) = (reach(frame, -1), reach(frame, 1));
        let length = last - first + 1;
        // Noise that runs straight into a vowel without being much longer than
        // the shortest breath is the start of a word, such as "h".
        let into_vowel = (1..=2).any(|k| self.flag(last + k) & VOICED != 0);
        length >= self.min_frames && !(into_vowel && length < self.min_frames + 6)
    }

    /// The new cut targets for the sound that leaves from here on.
    fn decide(&mut self, p: &Params, position: f64) -> (f64, f64) {
        let out = self.newest - AHEAD;
        let found = self.in_breath(out);
        self.marked = found;
        let next = found || self.in_breath(out + 1);
        self.marked = found;
        let mut breath = next;
        let mut pop = (-1..=1).any(|k| self.flag(out + k) & POP != 0);
        for m in 0..p.count(0) {
            if position >= p.item(0, m, 0) && position < p.item(0, m, 1) {
                match p.item(0, m, 2) as usize {
                    0 => (breath, pop) = (false, false),
                    1 => breath = true,
                    _ => pop = true,
                }
            }
        }
        let amount = p.get(AMOUNT) / 100.0;
        let lower = if p.get(BREATH_MODE) < 0.5 || !breath { p.get(BREATH_DB) } else { (self.loudest(out) - self.loud_db - p.get(BREATH_TO_DB)).clamp(0.0, 48.0) };
        (if breath { amount * lower } else { 0.0 }, if pop { amount * p.get(POP_DB) } else { 0.0 })
    }
}

impl Tool for Breath {
    fn latency(&self) -> usize {
        LOOK
    }

    /// Breaths are judged against the stored loudness of the voice around them.
    fn measures_twice(&self, _params: &Params) -> bool {
        true
    }

    fn settled(&self) -> bool {
        self.quiet()
    }

    fn reset(&mut self) {
        self.delay.fill([0.0; 2]);
        self.at = 0;
        self.heard = [0.0; WINDOW];
        self.head = 0;
        self.pre = Svf::default();
        self.low = Default::default();
        self.flags = [0; KEPT];
        self.levels = [-120.0; KEPT];
        self.loud_db = -40.0;
        self.newest = -1;
        self.marked = false;
        self.voice_db = -40.0;
        self.low_db = -60.0;
        self.warm = 0;
        self.breath = 0.0;
        self.pop = 0.0;
        self.breath_cut = 0.0;
        self.pop_cut = 0.0;
        self.shelf_db = 0.0;
        self.shelf = Coef::low_shelf(self.pop_hz_g, 0.0);
        self.passage_db = -70.0;
        self.silent = LOOK;
        self.heard_silent = WINDOW;
        self.position = 0.0;
    }

    fn update(&mut self, p: &Params) {
        let fade = if p.get(STYLE) < 0.5 { [18.0, 30.0] } else { [3.0, 5.0] };
        self.edge_in = time_coef(fade[0], RATE);
        self.edge_out = time_coef(fade[1], RATE);
        self.pop_hz_g = warp(p.get(POP_HZ));
        self.min_frames = (p.get(MIN_MS) * RATE * 1e-3 / HOP as f64 + 0.5) as i64;
        self.shelf = Coef::low_shelf(self.pop_hz_g, -self.shelf_db);
        self.marked_until = (0..p.count(0)).filter(|&m| p.item(0, m, 2) as usize != 0).fold(0.0, |end: f64, m| end.max(p.item(0, m, 1)));
    }

    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let silent = io.left.iter().chain(io.right.iter()).all(|&v| v == 0.0);
        self.position = io.frame as f64 / RATE;
        if silent && self.quiet() {
            self.at = (self.at + n) % LOOK;
            io.meters.fill(0.0);
            return;
        }
        let listen = io.params.get(LISTEN) as usize;
        for i in 0..n {
            let pos = io.frame + i as i64;
            let (l, r) = (io.left[i], io.right[i]);
            self.silent = if l == 0.0 && r == 0.0 { (self.silent + 1).min(LOOK) } else { 0 };
            let mono = self.pre.tick(&self.pre_coef, Pair::splat((l as f64 + r as f64) * 0.5)).get()[0];
            if pos.rem_euclid(3) == 2 {
                self.heard[self.head] = mono as f32;
                self.heard_silent = if mono as f32 == 0.0 { (self.heard_silent + 1).min(WINDOW) } else { 0 };
                self.head = (self.head + 1) % WINDOW;
            }
            if pos.rem_euclid(HOP) == HOP - 1 {
                let loud = io.auto.input_lufs(0, i);
                self.passage_db = if loud > -69.0 { loud + 0.7 } else { -70.0 };
                let (flags, level) = self.analyse(io.params.get(SENSITIVITY));
                // Frames are counted on the input's time, which is never negative.
                self.newest = (pos + LOOK as i64).div_euclid(HOP);
                self.flags[self.newest as usize % KEPT] = flags;
                self.levels[self.newest as usize % KEPT] = level;
                (self.breath, self.pop) = self.decide(io.params, pos as f64 / RATE);
                self.pre.settle();
                self.low[0].settle();
            }
            for (cut, want, rise, fall) in [(&mut self.breath_cut, self.breath, self.edge_in, self.edge_out), (&mut self.pop_cut, self.pop, self.edge_in.max(5e-3), self.edge_out)] {
                *cut += if want > *cut { rise } else { fall } * (want - *cut);
                if want == 0.0 && *cut < 1e-4 {
                    *cut = 0.0;
                }
            }
            if pos.rem_euclid(16) == 0 && self.pop_cut != self.shelf_db {
                self.shelf_db = self.pop_cut;
                self.shelf = Coef::low_shelf(self.pop_hz_g, -self.shelf_db);
            }
            let [dl, dr] = self.delay[self.at];
            self.delay[self.at] = [l, r];
            self.at = (self.at + 1) % LOOK;
            let dry = Pair::new(dl as f64, dr as f64);
            let low = self.low[0].tick(&self.shelf, dry);
            if listen == 2 {
                io.left[i] = if self.breath > 0.0 { 1.0 } else { 0.0 };
                io.right[i] = if self.pop > 0.0 { 1.0 } else { 0.0 };
                continue;
            }
            let k = if self.breath_cut == 0.0 { 1.0 } else { gain_fast(-self.breath_cut) };
            let y = low.mul(Pair::splat(k));
            let [a, b] = if listen == 1 { dry.sub(y).get() } else { y.get() };
            io.left[i] = a as f32;
            io.right[i] = b as f32;
        }
        io.meters[0] = self.breath_cut as f32;
        io.meters[1] = self.pop_cut as f32;
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let fft = Fft::new(WINDOW);
    let window: [f64; WINDOW] = core::array::from_fn(|i| 0.5 - 0.5 * cos(2.0 * PI * i as f64 / WINDOW as f64));
    // The window's own autocorrelation, at 1 for lag 0.
    let mut window_acf = [0.0; WINDOW];
    let zero: f64 = window.iter().map(|w| w * w).sum();
    for (lag, out) in window_acf.iter_mut().enumerate() {
        let mut r = 0.0;
        for i in 0..WINDOW {
            r += window[i] * window[(i + lag) % WINDOW];
        }
        *out = (r / zero).max(0.05);
    }
    let shelf = Coef::low_shelf(warp(150.0), 0.0);
    let mut t = Breath {
        delay: vec![[0.0; 2]; LOOK],
        at: 0,
        silent: LOOK,
        heard_silent: WINDOW,
        marked_until: 0.0,
        position: 0.0,
        heard: [0.0; WINDOW],
        head: 0,
        pre: Svf::default(),
        pre_coef: Coef::low(warp(6800.0)),
        fft,
        window,
        window_acf,
        re: [0.0; WINDOW],
        im: [0.0; WINDOW],
        flags: [0; KEPT],
        levels: [-120.0; KEPT],
        loud_db: -40.0,
        newest: -1,
        marked: false,
        voice_db: -40.0,
        low_db: -60.0,
        warm: 0,
        breath: 0.0,
        pop: 0.0,
        low: Default::default(),
        shelf,
        shelf_db: 0.0,
        breath_cut: 0.0,
        pop_cut: 0.0,
        edge_in: 1.0,
        edge_out: 1.0,
        pop_hz_g: 0.0,
        min_frames: 8,
        passage_db: -70.0,
    };
    t.update(params);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:breath",
    version: 1,
    label: "Breaths and pops",
    status: Status::Ready,
    controls: CONTROLS,
    groups: GROUPS,
    key: false,
    meters: &["breath_cut_db", "pop_cut_db"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make,
}];
