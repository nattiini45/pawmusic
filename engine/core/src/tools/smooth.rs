//! `paw:smooth`: tames harsh and ringing parts as they appear, or pulls the
//! tone toward a target.
//!
//! A short-time spectrum (J. Allen and L. Rabiner, "A unified approach to
//! short-time Fourier analysis and synthesis", Proc. IEEE 65(11), 1977) with
//! frames of 43 ms every 11 ms and a root-Hann window on both sides. Each
//! frequency is compared with a target and turned down, or up, by what it
//! exceeds the threshold. Spectra are smoothed over fractions of an octave
//! (P. Hatziantoniou and J. Mourjopoulos, "Generalized fractional-octave
//! smoothing of audio and acoustic responses", JAES 48(4), 2000), so a single
//! bin of noise is not mistaken for ringing. Only levels relative to the frame
//! itself are compared, so a quiet part is treated like a loud one.
//!
//! What is compared is the upper envelope of the spectrum, not the spectrum:
//! the valleys between the harmonics of a note are first filled (a greyscale
//! closing, J. Serra, "Image Analysis and Mathematical Morphology", 1982, run
//! with the sliding maximum of M. van Herk, Pattern Recognition Letters 13(7),
//! 1992), so a harmonic counts as too loud only against the other harmonics
//! and not against the gaps beside it.
//!
//! From about 150 Hz a single harmonic of a voice stands out of that envelope
//! just as ringing does. So when a frame is clearly one note, "neighbours" judges
//! it harmonic by harmonic instead (`smooth_voice.rs`).
//!
//! The tool adds the difference it makes to the delayed input. When nothing is
//! to be changed, nothing is transformed back, and every sample passes exactly.
//! The work of one frame is spread over the four blocks of its hop: the input's
//! transform, the levels (and the reference's transform), the changes, and the
//! way back.

use crate::math::{cos, db_fast, gain_fast, log2_fast, pow, time_coef, PI};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, RATE};
use crate::stft::Fft;

#[path = "smooth_voice.rs"]
mod voice;

const SIZE: usize = 2048;
const HOP: i64 = 512;
const BINS: usize = SIZE / 2 + 1;
const BIN_HZ: f64 = RATE / SIZE as f64;
/// Delay: one frame and one hop to spread the work over.
pub const LATENCY: usize = SIZE + HOP as usize;
/// Ring of the delayed input and of the differences (a power of two).
const RING: usize = 4096;
/// Where in the hop each part of the work happens, one in each 128-sample block.
const KEY: i64 = 63;
const LEVELS: i64 = 127;
const GAINS: i64 = 255;
const REBUILD: i64 = 383;
const TRANSFORM: i64 = HOP - 1;
/// The target of "own average" and "reference" moves slowly, so its envelope is
/// worked out once in this many frames.
const TARGET_EVERY: i64 = 4;
/// Marks a bin that no meter shows.
const UNSHOWN: u8 = u8::MAX;
/// Third-octave ranges shown on the meters, from 63 Hz.
const SHOWN: usize = 25;
/// Half widths in bins of the envelope: gaps up to twice this are filled before
/// a cut is judged (harmonics up to about 1.4 kHz apart), and up to the smaller
/// one before a boost, so a real hole stays a hole.
const FILL_CUT: usize = 31;
const FILL_BOOST: usize = 10;
/// The longest line the envelope works on: the spectrum and its mirror ends.
const PADDED: usize = BINS + 2 * FILL_CUT;

const AMOUNT: usize = 0;
const TARGET: usize = 1;
const MODE: usize = 2;
const SENSITIVITY: usize = 3;
const SHARPNESS: usize = 4;
const SPEED: usize = 5;
const ATTACKS: usize = 6;
const RANGE: usize = 7;
const LO: usize = 8;
const HI: usize = 9;
const LOW_AMOUNT: usize = 10;
const MID_AMOUNT: usize = 11;
const HIGH_AMOUNT: usize = 12;
const SPLIT_LOW: usize = 13;
const SPLIT_HIGH: usize = 14;
const TILT: usize = 15;
const WIDTH: usize = 16;
const LISTEN: usize = 17;

const CONTROLS: &[Control] = &[
    Control::linear("amount", "Smooth", "%", 0.0, 100.0, 50.0, 1.0, "One control for how strongly harsh and ringing parts are tamed. 0 leaves everything as it is."),
    Control::choice("target", "Compare with", &["neighbours", "own average", "reference", "range"], 0, "What counts as too much: what sticks out of its neighbourhood, more than this track usually has, more than the track on the key input, or outside a tonal range."),
    Control::choice("mode", "Direction", &["cut", "both"], 0, "Cut only lowers; both also raises what is missing."),
    Control::linear("sensitivity", "Sensitivity", "%", 0.0, 100.0, 50.0, 1.0, "Higher reacts to smaller bumps."),
    Control::linear("sharpness", "Sharpness", "%", 0.0, 100.0, 50.0, 1.0, "Higher goes after narrow ringing only; lower also evens broad bumps."),
    Control::linear("speed", "Speed", "%", 0.0, 100.0, 50.0, 1.0, "How quickly the changes follow the sound."),
    Control::linear("keep_attacks", "Keep attacks", "%", 0.0, 100.0, 50.0, 1.0, "Holds back while a new hit starts."),
    Control::linear("range_db", "Most change", "dB", 0.0, 24.0, 12.0, 0.1, "No frequency changes by more than this."),
    Control::log("lo_hz", "From", "Hz", 20.0, 20000.0, 100.0, 1.0, "Lowest frequency that may change."),
    Control::log("hi_hz", "To", "Hz", 20.0, 20000.0, 20000.0, 1.0, "Highest frequency that may change."),
    Control::linear("low_amount", "Lows", "%", 0.0, 200.0, 100.0, 1.0, "Scales the change in the low range."),
    Control::linear("mid_amount", "Mids", "%", 0.0, 200.0, 100.0, 1.0, "Scales the change in the middle range."),
    Control::linear("high_amount", "Highs", "%", 0.0, 200.0, 100.0, 1.0, "Scales the change in the high range."),
    Control::log("split_low_hz", "Low to mid", "Hz", 60.0, 1000.0, 300.0, 1.0, "Where the low range ends."),
    Control::log("split_high_hz", "Mid to high", "Hz", 1000.0, 12000.0, 3000.0, 1.0, "Where the high range begins."),
    Control::linear("tilt_db_oct", "Range slope", "dB/oct", -9.0, 3.0, -4.5, 0.1, "With the target \"range\": how the tone should fall per octave."),
    Control::linear("width_db", "Range width", "dB", 0.0, 24.0, 8.0, 0.1, "With the target \"range\": how far from the slope a frequency may sit."),
    Control::choice("listen", "Listen", &["off", "difference"], 0, "Hear only what is changed. Turn auto level off to hear true levels.").fixed(),
];

const METERS: &[&str] = &[
    "cut_db", "boost_db", "cut_63", "cut_80", "cut_100", "cut_125", "cut_160", "cut_200", "cut_250", "cut_315", "cut_400", "cut_500", "cut_630", "cut_800", "cut_1000", "cut_1250", "cut_1600", "cut_2000",
    "cut_2500", "cut_3150", "cut_4000", "cut_5000", "cut_6300", "cut_8000", "cut_10000", "cut_12500", "cut_16000",
];

/// Everything per bin lives on the heap once; nothing is made while playing.
struct Bins {
    re: [f64; SIZE],
    im: [f64; SIZE],
    key_re: [f64; SIZE],
    key_im: [f64; SIZE],
    /// Power now, smoothed over time.
    held: [f64; BINS],
    /// Long averages of this track and of the reference.
    usual: [f64; BINS],
    wanted: [f64; BINS],
    /// The change in dB in use.
    gain: [f64; BINS],
    /// Depth at every bin from the range and the three amounts.
    depth: [f64; BINS],
    /// Edges of the broad neighbourhood of every bin.
    from: [u16; BINS],
    to: [u16; BINS],
    scratch: [f64; BINS],
    level: [f64; BINS],
    sum: [f64; BINS + 1],
    /// The envelope of the sound, how far it stands for a boost, and the
    /// envelope of the target.
    envelope: [f64; BINS],
    under: [f64; BINS],
    target: [f64; BINS],
    /// The meter each bin belongs to.
    shown: [u8; BINS],
    /// Work space of the envelope.
    line: [f64; PADDED],
    left: [f64; PADDED],
    right: [f64; PADDED],
}

struct Smooth {
    fft: Fft,
    window: Vec<f64>,
    input: Vec<[f64; 2]>,
    key: Vec<[f64; 2]>,
    change: Vec<[f64; 2]>,
    bins: Box<Bins>,
    voice: Box<voice::Voice>,
    /// Samples taken since the last reset.
    count: usize,
    /// Silent samples in a row.
    quiet: usize,
    /// A frame waiting to be judged, then to be rebuilt.
    frame: bool,
    /// Whether this frame has levels whose changes are still to be set.
    judged: bool,
    /// The target's envelope is to be worked out at the next frame.
    stale: bool,
    /// Of the frame being judged: the quietest level that may change and how
    /// much a new hit holds back.
    floor: f64,
    hold: f64,
    keyed: bool,
    apply: bool,
    heard_before: bool,
    slow_db: f64,
    attack_hold: f64,
    mode: usize,
    both: bool,
    threshold: f64,
    slope: f64,
    range: f64,
    keep: f64,
    rise: f64,
    fall: f64,
    settle: f64,
    usual_coef: f64,
    tilt: f64,
    width: f64,
    shown: [f32; SHOWN + 2],
}

/// Power to dB, in place.
fn decibels(x: &mut [f64; BINS]) {
    x.iter_mut().for_each(|v| *v = 0.5 * db_fast(v.max(1e-20)));
}

fn smoothstep(x: f64) -> f64 {
    let x = x.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

impl Smooth {
    fn settings(&mut self, p: &Params, keyed: bool) {
        let amount = p.get(AMOUNT) / 100.0;
        self.mode = p.get(TARGET) as usize;
        if self.mode == 2 && !keyed {
            self.mode = 0;
        }
        self.both = p.get(MODE) >= 0.5;
        self.stale = true;
        self.threshold = 5.5 - 0.07 * p.get(SENSITIVITY);
        self.slope = (2.0 * amount).min(1.5);
        self.range = p.get(RANGE) * (2.0 * amount).min(1.0);
        self.keep = p.get(ATTACKS) / 100.0;
        let frame_rate = RATE / HOP as f64;
        let speed = p.get(SPEED) / 100.0;
        self.rise = time_coef(100.0 * pow(0.05, speed), frame_rate);
        self.fall = time_coef(600.0 * pow(0.07, speed), frame_rate);
        self.settle = time_coef(40.0 * pow(0.25, speed), frame_rate);
        self.usual_coef = time_coef(3000.0, frame_rate);
        self.tilt = p.get(TILT);
        self.width = p.get(WIDTH);
        let (lo, hi) = (p.get(LO), p.get(HI));
        let (low, high) = (p.get(SPLIT_LOW), p.get(SPLIT_HIGH));
        let amounts = [p.get(LOW_AMOUNT) / 100.0, p.get(MID_AMOUNT) / 100.0, p.get(HIGH_AMOUNT) / 100.0];
        // Half the neighbourhood in octaves: from 1 (broad) down to 1/6 (narrow).
        let half = pow(2.0, -p.get(SHARPNESS) / 100.0 * 2.585);
        let reach = pow(2.0, half);
        for k in 0..BINS {
            let hz = (k.max(1)) as f64 * BIN_HZ;
            // Soft edges a sixth of an octave wide.
            let octaves = |edge: f64| log2_fast(hz / edge) * 6.0;
            let inside = smoothstep(octaves(lo) + 0.5) * smoothstep(0.5 - octaves(hi));
            let up = smoothstep(log2_fast(hz / low) * 2.0 + 0.5);
            let top = smoothstep(log2_fast(hz / high) * 2.0 + 0.5);
            let region = amounts[0] * (1.0 - up) + amounts[1] * up * (1.0 - top) + amounts[2] * top;
            self.bins.depth[k] = if k == 0 { 0.0 } else { inside * region };
            self.bins.from[k] = ((k as f64 / reach) as usize).min(k.saturating_sub(4)) as u16;
            self.bins.to[k] = ((k as f64 * reach + 1.0) as usize).max(k + 5).min(BINS) as u16;
        }
    }

    /// Windows the newest frame and transforms it.
    fn transform(&mut self) {
        let start = self.count.wrapping_sub(SIZE);
        let b = &mut *self.bins;
        for i in 0..SIZE {
            let [l, r] = self.input[start.wrapping_add(i) % RING];
            b.re[i] = l * self.window[i];
            b.im[i] = r * self.window[i];
        }
        self.fft.forward(&mut b.re, &mut b.im);
    }

    /// The reference over the same stretch, a little later.
    fn transform_key(&mut self) {
        let start = self.count.wrapping_sub(SIZE + (KEY + 1) as usize);
        let b = &mut *self.bins;
        for i in 0..SIZE {
            let [l, r] = self.key[start.wrapping_add(i) % RING];
            b.key_re[i] = l * self.window[i];
            b.key_im[i] = r * self.window[i];
        }
        self.fft.forward(&mut b.key_re, &mut b.key_im);
    }

    /// The largest value within `half` bins of every bin of `line` (the spectrum
    /// between `half` mirrored bins at each end), times `sign`, into `out`.
    fn slide(line: &[f64], half: usize, sign: f64, out: &mut [f64; BINS], left: &mut [f64; PADDED], right: &mut [f64; PADDED]) {
        let width = 2 * half + 1;
        let n = line.len();
        for (run, from) in left[..n].chunks_mut(width).zip(line.chunks(width)) {
            let mut most = f64::NEG_INFINITY;
            for (o, &v) in run.iter_mut().zip(from) {
                most = if v > most { v } else { most };
                *o = most;
            }
        }
        for (run, from) in right[..n].chunks_mut(width).zip(line.chunks(width)) {
            let mut most = f64::NEG_INFINITY;
            for (o, &v) in run.iter_mut().zip(from).rev() {
                most = if v > most { v } else { most };
                *o = most;
            }
        }
        for ((o, &a), &b) in out.iter_mut().zip(&right[..BINS]).zip(&left[2 * half..n]) {
            *o = sign * if a > b { a } else { b };
        }
    }

    /// Writes `x` into `out` with every gap narrower than twice `half` filled to
    /// the level of its lower side. Peaks keep their height and width. Past the
    /// ends the spectrum is mirrored, as a real one is.
    fn fill(x: &[f64; BINS], half: usize, out: &mut [f64; BINS], line: &mut [f64; PADDED], left: &mut [f64; PADDED], right: &mut [f64; PADDED]) {
        let n = BINS + 2 * half;
        let mirrored = |line: &mut [f64; PADDED], x: &[f64; BINS], sign: f64| {
            for i in 0..half {
                line[i] = sign * x[half - i];
                line[half + BINS + i] = sign * x[BINS - 2 - i];
            }
            for (o, &v) in line[half..half + BINS].iter_mut().zip(x) {
                *o = sign * v;
            }
        };
        mirrored(line, x, 1.0);
        Self::slide(&line[..n], half, 1.0, out, left, right);
        // The smallest value is the largest of the negated ones.
        mirrored(line, out, -1.0);
        Self::slide(&line[..n], half, -1.0, out, left, right);
    }

    /// Fractional-octave smoothing of `x` into `out` with a narrow window of
    /// about 1/50 octave each side, at least one bin.
    fn narrow(x: &[f64; BINS], sum: &mut [f64; BINS + 1], out: &mut [f64; BINS]) {
        sum[0] = 0.0;
        for k in 0..BINS {
            sum[k + 1] = sum[k] + x[k];
        }
        for k in 0..BINS {
            let half = 1 + k / 72;
            let (a, b) = (k.saturating_sub(half), (k + half + 1).min(BINS));
            out[k] = (sum[b] - sum[a]).max(0.0) / (b - a) as f64;
        }
    }

    /// Mean of `x` over each bin's broad neighbourhood.
    fn broad(x: &[f64; BINS], sum: &mut [f64; BINS + 1], from: &[u16; BINS], to: &[u16; BINS], out: &mut [f64; BINS]) {
        sum[0] = 0.0;
        for k in 0..BINS {
            sum[k + 1] = sum[k] + x[k];
        }
        for k in 0..BINS {
            let (a, b) = (from[k] as usize, to[k] as usize);
            out[k] = (sum[b] - sum[a]) / (b - a) as f64;
        }
    }

    fn power(re: &[f64; SIZE], im: &[f64; SIZE], k: usize) -> f64 {
        let m = (SIZE - k) % SIZE;
        0.25 * (re[k] * re[k] + im[k] * im[k] + re[m] * re[m] + im[m] * im[m])
    }

    /// Reads the levels of the frame just transformed (number `index` of the
    /// song) and, when they are due, those of the target.
    fn levels(&mut self, index: i64) {
        self.judged = false;
        let mut total = 0.0;
        {
            let b = &mut *self.bins;
            for k in 0..BINS {
                let p = Self::power(&b.re, &b.im, k);
                total += p;
                b.scratch[k] = p;
            }
        }
        let loud = total > 1e-9;
        if !loud {
            // Silence: the changes fade and the averages keep what they know.
            let fall = self.fall;
            self.apply = false;
            self.voice.forget();
            for g in self.bins.gain.iter_mut() {
                *g += fall * (0.0 - *g);
                if g.abs() < 0.02 {
                    *g = 0.0;
                } else {
                    self.apply = true;
                }
            }
            self.meters();
            return;
        }
        let level_db = 0.5 * db_fast(total.max(1e-30));
        let onset = smoothstep((level_db - self.slow_db - 3.0) / 9.0);
        self.slow_db += if level_db > self.slow_db { 0.15 } else { 0.05 } * (level_db - self.slow_db);
        self.attack_hold = onset.max(self.attack_hold * 0.6);
        self.hold = 1.0 - self.keep * self.attack_hold;

        let first = !self.heard_before;
        self.heard_before = true;
        let (settle, usual) = (if first { 1.0 } else { self.settle }, if first { 1.0 } else { self.usual_coef });
        let b = &mut *self.bins;
        for k in 0..BINS {
            b.held[k] += settle * (b.scratch[k] - b.held[k]);
            b.usual[k] += usual * (b.scratch[k] - b.usual[k]);
        }
        if self.mode == 2 {
            for k in 0..BINS {
                let p = Self::power(&b.key_re, &b.key_im, k);
                b.wanted[k] += if first { 1.0 } else { self.usual_coef * 3.0 } * (p - b.wanted[k]);
            }
        }
        // The level of each bin in dB, narrowly smoothed.
        Self::narrow(&b.held, &mut b.sum, &mut b.level);
        let strongest = b.level.iter().fold(0.0f64, |m, &v| if v > m { v } else { m });
        self.floor = 0.5 * db_fast(strongest.max(1e-20)) - 60.0;
        decibels(&mut b.level);
        if (self.mode == 1 || self.mode == 2) && (self.stale || index.rem_euclid(TARGET_EVERY) == 0) {
            self.stale = false;
            let target = if self.mode == 1 { &b.usual } else { &b.wanted };
            Self::narrow(target, &mut b.sum, &mut b.scratch);
            decibels(&mut b.scratch);
            Self::fill(&b.scratch, FILL_CUT, &mut b.target, &mut b.line, &mut b.left, &mut b.right);
        }
        self.judged = true;
    }

    /// Sets the change of every bin from the levels just read.
    fn gains(&mut self) {
        self.judged = false;
        let floor = self.floor;
        let b = &mut *self.bins;
        let voice = &mut *self.voice;
        if self.mode == 0 {
            voice.listen(&b.scratch);
            voice.compare(&b.scratch, &b.level, floor, self.threshold);
        } else {
            voice.forget();
        }
        // `scratch` becomes how far each bin stands above its target, in dB, and
        // `under` how far it stands for a boost.
        match self.mode {
            0 => {
                for (half, out) in [(FILL_CUT, &mut b.scratch), (FILL_BOOST, &mut b.under)] {
                    if half == FILL_BOOST && !self.both {
                        break;
                    }
                    Self::fill(&b.level, half, &mut b.envelope, &mut b.line, &mut b.left, &mut b.right);
                    Self::broad(&b.envelope, &mut b.sum, &b.from, &b.to, out);
                    for k in 0..BINS {
                        out[k] = b.envelope[k] - out[k];
                    }
                }
            }
            1 | 2 => {
                Self::fill(&b.level, FILL_CUT, &mut b.envelope, &mut b.line, &mut b.left, &mut b.right);
                // Only the shape counts, so both are set to the same mean level.
                let (mut mine, mut theirs, mut n) = (0.0, 0.0, 0.0);
                for k in 2..BINS {
                    if b.level[k] > floor {
                        // Weighted like log frequency, so the top octave does not rule.
                        let w = 1.0 / k as f64;
                        mine += w * b.envelope[k];
                        theirs += w * b.target[k];
                        n += w;
                    }
                }
                let shift = if n > 0.0 { (mine - theirs) / n } else { 0.0 };
                for k in 0..BINS {
                    b.scratch[k] = b.envelope[k] - b.target[k] - shift;
                }
            }
            _ => {
                // Against a slope: a third of an octave of the spectrum at a time.
                Self::broad(&b.level, &mut b.sum, &b.from, &b.to, &mut b.scratch);
                let slope = |k: usize| self.tilt * log2_fast(k.max(1) as f64 * BIN_HZ / 1000.0);
                let (mut mean, mut n) = (0.0, 0.0);
                for k in 4..BINS {
                    if b.level[k] > floor {
                        // Weighted like log frequency, so the top octave does not rule.
                        let w = 1.0 / k as f64;
                        mean += w * (b.level[k] - slope(k));
                        n += w;
                    }
                }
                let mean = if n > 0.0 { mean / n } else { 0.0 };
                for k in 0..BINS {
                    let off = b.level[k] - slope(k) - mean;
                    let half = self.width * 0.5;
                    b.scratch[k] = if off > half { off - half } else if off < -half { off + half } else { 0.0 };
                }
            }
        }
        let threshold = if self.mode == 3 { 0.0 } else { self.threshold };
        let under = if self.mode == 0 { &b.under } else { &b.scratch };
        let mut any = false;
        for k in 0..BINS {
            let over = b.scratch[k];
            let loud = b.level[k] > floor;
            let mut cut = if loud && over > threshold { over - threshold } else { 0.0 };
            if voice.shield > 0.0 {
                cut = (1.0 - voice.shield) * cut + voice.sure * voice.over[k];
            }
            let mut want = -cut * self.slope;
            if cut == 0.0 && loud && self.both && over <= threshold && under[k] < -threshold {
                want = (-under[k] - threshold) * self.slope;
            }
            want = (want * b.depth[k] * self.hold).clamp(-self.range, self.range);
            let g = &mut b.gain[k];
            let c = if want.abs() > g.abs() { self.rise } else { self.fall };
            *g += c * (want - *g);
            if g.abs() < 0.02 && want == 0.0 {
                *g = 0.0;
            }
            any |= *g != 0.0;
        }
        self.apply = any;
        self.meters();
    }

    fn meters(&mut self) {
        let gain = &self.bins.gain;
        self.shown = [0.0; SHOWN + 2];
        for (&g, &band) in gain.iter().zip(&self.bins.shown).skip(1) {
            if g == 0.0 {
                continue;
            }
            let cut = (-g) as f32;
            self.shown[0] = self.shown[0].max(cut);
            self.shown[1] = self.shown[1].max(g as f32);
            if band != UNSHOWN {
                let v = &mut self.shown[2 + band as usize];
                *v = v.max(cut);
            }
        }
    }

    /// Turns the change back into sound and adds it where the frame sat.
    fn rebuild(&mut self) {
        let start = self.count.wrapping_sub(SIZE + (REBUILD + 1) as usize);
        let b = &mut *self.bins;
        for k in 0..BINS {
            let g = b.gain[k];
            let f = if g == 0.0 { 0.0 } else { gain_fast(g) - 1.0 };
            b.re[k] *= f;
            b.im[k] *= f;
            if k > 0 && k < SIZE / 2 {
                b.re[SIZE - k] *= f;
                b.im[SIZE - k] *= f;
            }
        }
        // The inverse is the forward transform with the two parts swapped.
        self.fft.forward(&mut b.im, &mut b.re);
        // Root-Hann squared over four overlapping frames adds up to 2.
        let scale = 0.5 / SIZE as f64;
        for i in 0..SIZE {
            let w = self.window[i] * scale;
            let slot = &mut self.change[start.wrapping_add(i) % RING];
            slot[0] += b.re[i] * w;
            slot[1] += b.im[i] * w;
        }
    }

    fn still(&self) -> bool {
        self.quiet >= RING && !self.apply && !self.frame
    }
}

impl Tool for Smooth {
    fn latency(&self) -> usize {
        LATENCY
    }

    fn reset(&mut self) {
        self.input.fill([0.0; 2]);
        self.key.fill([0.0; 2]);
        self.change.fill([0.0; 2]);
        let b = &mut *self.bins;
        b.held = [0.0; BINS];
        b.usual = [0.0; BINS];
        b.wanted = [0.0; BINS];
        b.gain = [0.0; BINS];
        self.voice.forget();
        self.count = 0;
        self.quiet = RING;
        self.frame = false;
        self.judged = false;
        self.stale = true;
        self.apply = false;
        self.heard_before = false;
        self.slow_db = -120.0;
        self.attack_hold = 0.0;
        self.shown = [0.0; SHOWN + 2];
    }

    fn update(&mut self, _params: &Params) {
        // Read with the key in `process`.
        self.threshold = f64::NAN;
    }

    fn settled(&self) -> bool {
        self.still() && !self.keyed
    }

    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let mut key = [[0.0f32; 16]; 2];
        let keyed = match io.key() {
            Some((l, r)) => {
                key[0][..n].copy_from_slice(l);
                key[1][..n].copy_from_slice(r);
                true
            }
            None => false,
        };
        if self.threshold.is_nan() || keyed != self.keyed {
            self.keyed = keyed;
            self.settings(io.params, keyed);
        }
        let silent = io.left.iter().chain(io.right.iter()).all(|&v| v == 0.0);
        // With a reference connected, its ring has to go on filling.
        if silent && !keyed && self.still() {
            self.count = self.count.wrapping_add(n);
            io.meters.fill(0.0);
            return;
        }
        let listen = io.params.get(LISTEN) >= 0.5;
        for i in 0..n {
            let pos = io.frame + i as i64;
            let x = [io.left[i] as f64, io.right[i] as f64];
            self.quiet = if x == [0.0; 2] { (self.quiet + 1).min(RING) } else { 0 };
            let at = self.count % RING;
            self.input[at] = x;
            if keyed {
                self.key[at] = [key[0][i] as f64, key[1][i] as f64];
            }
            let out = self.count.wrapping_sub(LATENCY) % RING;
            let dry = self.input[out];
            let change = self.change[out];
            self.change[out] = [0.0; 2];
            self.count = self.count.wrapping_add(1);
            match pos.rem_euclid(HOP) {
                TRANSFORM => {
                    // A frame of nothing but silence is not worth a transform.
                    self.frame = self.quiet < SIZE || self.apply;
                    if self.frame {
                        self.transform();
                    }
                }
                KEY if self.frame && self.mode == 2 => self.transform_key(),
                LEVELS if self.frame => self.levels(pos.div_euclid(HOP)),
                GAINS if self.judged => self.gains(),
                REBUILD if self.frame => {
                    if self.apply {
                        self.rebuild();
                    }
                    self.frame = false;
                }
                _ => {}
            }
            let y = if listen { change } else { [dry[0] + change[0], dry[1] + change[1]] };
            io.left[i] = y[0] as f32;
            io.right[i] = y[1] as f32;
        }
        for (m, v) in io.meters.iter_mut().zip(self.shown) {
            *m = v;
        }
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let window: Vec<f64> = (0..SIZE).map(|i| crate::math::sqrt(0.5 - 0.5 * cos(2.0 * PI * i as f64 / SIZE as f64))).collect();
    let bins = Box::new(Bins {
        re: [0.0; SIZE],
        im: [0.0; SIZE],
        key_re: [0.0; SIZE],
        key_im: [0.0; SIZE],
        held: [0.0; BINS],
        usual: [0.0; BINS],
        wanted: [0.0; BINS],
        gain: [0.0; BINS],
        depth: [0.0; BINS],
        from: [0; BINS],
        to: [1; BINS],
        scratch: [0.0; BINS],
        level: [0.0; BINS],
        sum: [0.0; BINS + 1],
        envelope: [0.0; BINS],
        under: [0.0; BINS],
        target: [0.0; BINS],
        shown: core::array::from_fn(|k| {
            let band = 3.0 * log2_fast(k.max(1) as f64 * BIN_HZ / 63.0) + 0.5;
            if band >= 0.0 && (band as usize) < SHOWN { band as u8 } else { UNSHOWN }
        }),
        line: [0.0; PADDED],
        left: [0.0; PADDED],
        right: [0.0; PADDED],
    });
    let mut t = Smooth {
        fft: Fft::new(SIZE),
        window,
        input: vec![[0.0; 2]; RING],
        key: vec![[0.0; 2]; RING],
        change: vec![[0.0; 2]; RING],
        bins,
        voice: Box::new(voice::Voice::new()),
        count: 0,
        quiet: RING,
        frame: false,
        judged: false,
        stale: true,
        floor: 0.0,
        hold: 1.0,
        keyed: false,
        apply: false,
        heard_before: false,
        slow_db: -120.0,
        attack_hold: 0.0,
        mode: 0,
        both: false,
        threshold: f64::NAN,
        slope: 0.0,
        range: 0.0,
        keep: 0.0,
        rise: 1.0,
        fall: 1.0,
        settle: 1.0,
        usual_coef: 1.0,
        tilt: 0.0,
        width: 0.0,
        shown: [0.0; SHOWN + 2],
    };
    t.settings(params, false);
    t.threshold = f64::NAN;
    Box::new(t)
}


pub const DEFS: &[Def] = &[Def {
    kind: "paw:smooth",
    version: 1,
    label: "Smoother",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: METERS,
    auto: Auto::LEVEL,
    make,
}];
