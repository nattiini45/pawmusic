//! `paw:limit` versions 2 to 4: the mastering limiter. Version 4's last stage is
//! in `limit_low.rs`; all else is shared. Version 2's clean
//! one-band sound at the default settings is version 1's, sample for sample.
//!
//! Path: attack emphasis, input gain, optional four-band limiting, in version 2
//! a linear-phase low-pass at 0.45 of the sample rate, then the true-peak stage
//! of version 1 (8-phase detector, lookahead gain ramp). Version 3 has no
//! low-pass, so its detector is longer. Sources: the reconstruction
//! and lookahead method of ITU-R BS.1770 annex 2 (true peak) and Giannoulis,
//! Massberg and Reiss, "Digital Dynamic Range Compressor Design" (JAES 2012,
//! soft knee); crossovers after Linkwitz (JAES 1976).
//!
//! **Loudness target.** While the song is measured, the same gain stage runs at
//! seventeen input gains side by side and records the loudness of each. The pass
//! then finds the gain whose loudness (ITU-R BS.1770-4, gated) is the target,
//! by monotone cubic interpolation (Fritsch and Carlson, "Monotone piecewise
//! cubic interpolation", SIAM J. Numer. Anal. 1980), and stores that one gain.
//! Live and the export replay the same number.

use crate::auto::{AutoBus, Lane, HOP};
use crate::math::{db_fast, exp, gain_fast, pow, time_coef};
use crate::meter::{lufs, mean_square_of_lufs};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE, TURNS, EARLIER};
use crate::tools::multiband::crossover::{Bands, Design, Signal, BANDS};

use super::dsp::{Delay, Detector, Envelope, Follower, History, Release, TAPS};
use super::{band, kernel, wide_kernel, BAND_TAPS, MARGIN_DB};

#[path = "limit_low.rs"]
pub mod low;
use low::{Law, Method, Stage as LowStage, Trial};

const CEILING: usize = 0;
const RELEASE: usize = 1;
const MODE: usize = 2;
const GAIN: usize = 3;
const TARGET: usize = 4;
const MEASURE: usize = 5;
const TRUE_PEAK: usize = 6;
const AUTO_RELEASE: usize = 7;
const LOOKAHEAD: usize = 8;
const EMPHASIS: usize = 9;
const LINK: usize = 10;
const BANDS_CHOICE: usize = 11;
const CHARACTER: usize = 12;
const LOW_END: usize = 13;

const CONTROLS: &[Control] = &[
    Control::linear("ceiling_db", "Ceiling", "dB", -24.0, 0.0, -1.0, 0.1, "The true peak the output stays under."),
    Control::log("release_ms", "Release", "ms", 10.0, 1000.0, 100.0, 1.0, "How fast the level comes back after a peak."),
    Control::choice("mode", "Drive by", &["gain", "loudness"], 0, "Push in a set gain, or reach a loudness measured over the whole song.").fixed(),
    Control::linear("gain_db", "Gain", "dB", 0.0, 30.0, 0.0, 0.1, "Drive by gain: how far the sound is pushed into the ceiling."),
    Control::linear("target_lufs", "Loudness", "LUFS", -36.0, -5.0, -14.0, 0.1, "Drive by loudness: the integrated loudness to reach.").fixed(),
    Control::choice("measure", "Measure", &["whole_song", "loudest_part"], 0, "Whether the loudness is that of the whole song or of its loudest ten seconds.").fixed(),
    Control::switch("true_peak", "True peak", true, "Keeps the peaks between samples under the ceiling, not only the samples.").fixed(),
    Control::switch("auto_release", "Auto release", false, "Releases quickly after single peaks and slowly after long loud stretches.").fixed(),
    Control::linear("lookahead_ms", "Lookahead", "ms", 0.5, 10.0, 1.5, 0.1, "How early the gain starts to move before a peak. Adds the same delay.").structural(),
    Control::linear("emphasis", "Attack emphasis", "", 0.0, 1.0, 0.0, 0.01, "Lifts the first moments of each hit before limiting, so punch survives."),
    Control::linear("link", "Stereo link", "", 0.0, 1.0, 1.0, 0.01, "1 lowers both sides together; 0 lets each side be limited on its own."),
    Control::choice("bands", "Bands", &["one", "four"], 0, "Four limits low, low middle, high middle and high apart first, so lows don't pump the highs.").structural(),
    Control::choice("character", "Character", &["clean", "punch", "dense"], 0, "Clean is the neutral ramp. Punch moves later and releases faster. Dense starts softly below the ceiling.").structural()
        .heard_as(&["Neutral.", "Lets hits through.", "Louder and denser."]),
];

/// Version 4's: a longer lookahead and release as its defaults, and how it
/// keeps low notes clean.
const CONTROLS_4: &[Control] = &{
    let mut all = [CONTROLS[0]; LOW_END + 1];
    let mut i = 0;
    while i < CONTROLS.len() {
        all[i] = CONTROLS[i];
        i += 1;
    }
    all[RELEASE].default = 120.0;
    all[LOOKAHEAD].default = 10.0;
    all[LOOKAHEAD].help = "How early the gain starts to move before a peak. Adds the same delay, twice with shave.";
    all[LOW_END] = Control::choice("low_end", "Low notes", &["kick_rounded", "kick_whole", "bass_apart", EARLIER], 0, "What happens to low notes and the kick.")
        .heard_as(&[
            "Low notes stay round; the tip of the kick is rounded off, so the rest dips less.",
            "Low notes stay round; the kick keeps its tip, and everything dips with it.",
            "Bass is limited on its own, so a kick ducks hats and pads less; quieter for the same push.",
            "The earlier limiter: a little louder, but low notes can turn rough when pushed.",
        ])
        .structural();
    all
};

/// Input gains in dB the loudness pass measures side by side.
pub const CANDIDATES: [f64; 17] = [-18.0, -12.0, -7.0, -3.0, 0.0, 2.5, 5.0, 7.5, 10.0, 12.5, 15.0, 17.5, 20.0, 22.5, 25.0, 27.5, 30.0];
const K: usize = CANDIDATES.len();
/// Knee width of the dense character in dB.
const KNEE_DB: f64 = 4.0;
/// Band limiters of the four-band action, in dB below the ceiling.
const BAND_BELOW: [f64; 4] = [3.0, 5.0, 7.0, 9.0];
/// And how much slower or faster each releases.
const BAND_RELEASE: [f64; 4] = [2.0, 1.0, 0.7, 0.5];
const SPLITS: [f64; 5] = [120.0, 1000.0, 6000.0, 12000.0, 16000.0];
/// Steps of the loudest-part window: ten seconds.
const PART_STEPS: usize = 100;

fn look_samples(ms: f64) -> usize {
    (ms * 1e-3 * RATE + 0.5) as usize
}

/// Delay of the instance with these structural settings.
pub fn latency_of(lookahead_ms: f64, four: bool) -> usize {
    latency_of_look(look_samples(lookahead_ms), four)
}

/// The same for every version: version 3 spends the band limit's delay on its
/// detector.
fn latency_of_look(look: usize, four: bool) -> usize {
    look + TAPS / 2 + (BAND_TAPS - 1) / 2 + if four { look } else { 0 }
}

struct FourBands {
    design: Design,
    signal: Signal,
    /// See `Tool::unchanged`.
    turns: [Signal; TURNS],
    env: [Envelope; 4],
    delay: [Delay; 4],
}

/// One input gain measured side by side with the others.
struct Candidate {
    gain: f64,
    env: Envelope,
    /// Four-band action only: its own band envelopes, and the sum's delay.
    band_env: [Envelope; 4],
    sum_delay: Delay,
    /// Version 4 only: its last stage.
    trial: Option<Box<Trial>>,
}

/// The crossover under `apart`.
struct LowSplit {
    design: Design,
    signal: Signal,
    turns: [Signal; TURNS],
}

/// What version 4 adds.
struct Low {
    method: Method,
    stage: LowStage,
    law: Law,
    split: Option<LowSplit>,
}

/// One piece on its way into version 4's last stage.
struct Piece {
    sound: [[f64; CHUNK]; 2],
    /// Four-band action: each band before its gain, for the loudness pass.
    bands: [[[f64; 2]; 4]; CHUNK],
}

struct Master {
    look: usize,
    character: usize,
    four: Option<Box<FourBands>>,
    /// Version 3 on: the whole band goes out.
    full: bool,
    low: Option<Box<Low>>,
    fir: Vec<f64>,
    fir_history: History,
    fir_quiet: usize,
    plain: Delay,
    detector: Detector,
    out_delay: Delay,
    env: [Envelope; 2],
    apart: bool,
    /// The gain applied to each sample on its way to the output.
    gains: Vec<f64>,
    gain_at: usize,
    fast: Follower,
    slow: Follower,
    candidates: Vec<Candidate>,
    ceiling: f64,
    ceiling_db: f64,
    release: Release,
    band_release: [Release; 4],
    loudness_mode: bool,
    true_peak: bool,
    target_lufs: f64,
    loudest: bool,
    /// Gain of the loudness mode in dB, and where the running estimate is heading.
    drive_db: f64,
    goal_db: f64,
    drive: f64,
    steps_seen: usize,
    started: bool,
}

impl Master {
    /// Gain a peak of `p` needs.
    #[inline]
    fn need(&self, p: f64) -> f64 {
        low::need(self.ceiling, self.character == 2, KNEE_DB, p)
    }

    /// Version 4's last stage for a piece, and the loudness pass through it.
    fn finish_low(&mut self, io: &mut Io, piece: &mut Piece, drives: &[f64; CHUNK], measuring: bool, link: f64, least: &mut f64) {
        let Some(mut low) = self.low.take() else { return };
        let n = io.len();
        let mut under = [[0.0; CHUNK]; 2];
        if let Some(split) = &mut low.split {
            let mut parts: Bands = [[[0.0; CHUNK]; 2]; BANDS];
            split.signal.run(&mut split.design, &piece.sound, n, &mut parts);
            for c in 0..2 {
                for i in 0..n {
                    under[c][i] = parts[0][c][i];
                    piece.sound[c][i] = parts[0][c][i] + parts[1][c][i];
                }
            }
        }
        let lag = low.stage.detector_lag();
        let whole = low::latency(low.method, self.look, lag);
        for i in 0..n {
            let size = self.gains.len();
            self.gains[self.gain_at] = drives[i];
            let gain_then = self.gains[(self.gain_at + size - lag) % size];
            self.gain_at = (self.gain_at + 1) % size;
            // As above: nothing that would leave before the song starts.
            let cut = io.frame + ((i + whole) as i64) < 0;
            let z = if cut { [0.0; 2] } else { [piece.sound[0][i], piece.sound[1][i]] };
            let lows = if cut { [0.0; 2] } else { [under[0][i], under[1][i]] };
            let skip = measuring.then(|| low.law.ceiling * 0.794 * gain_then / gain_fast(CANDIDATES[K - 1]).max(gain_then));
            let (out, heard) = low.stage.tick(z, lows, &low.law, link, self.true_peak, skip);
            *least = least.min(out.least);
            io.left[i] = out.sound[0] as f32;
            io.right[i] = out.sound[1] as f32;
            if !measuring {
                continue;
            }
            for k in 0..K {
                let c = &mut self.candidates[k];
                let Some(trial) = &mut c.trial else { continue };
                let (before, after) = if self.four.is_none() {
                    let peak = heard.peak[0].max(heard.peak[1]) / gain_then;
                    let dry = |x: [f64; 2]| [x[0] / gain_then, x[1] / gain_then];
                    trial.tick(peak, dry(heard.sound), dry(heard.low), c.gain, &low.law)
                } else {
                    let mut sum = [0.0; 2];
                    let mut bass = [0.0; 2];
                    for b in 0..4 {
                        let band = [piece.bands[i][b][0] / drives[i], piece.bands[i][b][1] / drives[i]];
                        let p = band[0].abs().max(band[1].abs()) * c.gain;
                        let top = low.law.ceiling * gain_fast(-BAND_BELOW[b]);
                        let g = c.band_env[b].push(if p > top { top / p } else { 1.0 }, &self.band_release[b]);
                        sum[0] += band[0] * g;
                        sum[1] += band[1] * g;
                        if b == 0 {
                            // The lowest band stands in for the part under 140 Hz.
                            bass = [band[0] * g, band[1] * g];
                        }
                    }
                    trial.tick(sum[0].abs().max(sum[1].abs()), sum, bass, c.gain, &low.law)
                };
                io.auto.record(k + 1, i, (before[0] as f32, before[1] as f32), (after[0] as f32, after[1] as f32));
            }
        }
        self.low = Some(low);
    }

    #[inline]
    fn boost(&mut self, x: [f64; 2], amount: f64) -> [f64; 2] {
        let level = x[0].abs().max(x[1].abs());
        let fast = self.fast.tick(level);
        let slow = self.slow.tick(level).max(1e-5);
        if amount <= 0.0 || fast <= slow {
            return x;
        }
        let g = gain_fast((db_fast(fast / slow) - 1.5).clamp(0.0, 6.0) * amount);
        [x[0] * g, x[1] * g]
    }
}

/// Mean square of the 400 ms block that starts at step `h`, after `scale`.
#[inline]
fn block(sums: &[[f64; 2]], h: usize, side: usize, scale: f64) -> f64 {
    let mut s = 0.0;
    for step in &sums[h..h + 4] {
        s += step[side];
    }
    s * scale / (4.0 * HOP as f64)
}

/// Integrated loudness (absolute gate -70 LUFS, relative gate -10 LU), or of the
/// loudest ten seconds. `side` 0 is before, 1 after. No allocation.
pub fn loudness_of(sums: &[[f64; 2]], side: usize, scale: f64, loudest: bool) -> Option<f64> {
    if sums.len() < 4 {
        return None;
    }
    let floor = mean_square_of_lufs(-70.0);
    let blocks = sums.len() - 3;
    if loudest {
        let window = (PART_STEPS - 3).min(blocks);
        let (mut sum, mut count) = (0.0, 0usize);
        let mut best: Option<f64> = None;
        for h in 0..blocks {
            let v = block(sums, h, side, scale);
            if v > floor {
                sum += v;
                count += 1;
            }
            if h >= window {
                let old = block(sums, h - window, side, scale);
                if old > floor {
                    sum -= old;
                    count -= 1;
                }
            }
            if h + 1 >= window && count > 0 {
                let mean = sum / count as f64;
                best = Some(best.map_or(mean, |b: f64| b.max(mean)));
            }
        }
        return best.map(lufs);
    }
    let above = |line: f64| {
        let (mut sum, mut count) = (0.0, 0usize);
        for h in 0..blocks {
            let v = block(sums, h, side, scale);
            if v > line {
                sum += v;
                count += 1;
            }
        }
        (count > 0).then(|| sum / count as f64)
    };
    let first = above(floor)?;
    above(floor.max(first * 0.1)).map(lufs)
}

/// The input gain whose measured loudness is `target`: monotone cubic through
/// the candidates, one for one below them.
pub fn gain_for(points: &[f64; K], target: f64) -> f64 {
    if target <= points[0] {
        return CANDIDATES[0] + (target - points[0]);
    }
    if target >= points[K - 1] {
        return CANDIDATES[K - 1];
    }
    let i = (0..K - 1).find(|&i| points[i + 1] >= target).unwrap_or(K - 2);
    let secant = |j: usize| (points[j + 1] - points[j]) / (CANDIDATES[j + 1] - CANDIDATES[j]);
    let slope = |j: usize| {
        if j == 0 {
            return secant(0).max(0.0);
        }
        if j == K - 1 {
            return secant(K - 2).max(0.0);
        }
        let (a, b) = (secant(j - 1), secant(j));
        if a <= 0.0 || b <= 0.0 {
            return 0.0;
        }
        let (h0, h1) = (CANDIDATES[j] - CANDIDATES[j - 1], CANDIDATES[j + 1] - CANDIDATES[j]);
        let (w0, w1) = (2.0 * h1 + h0, h1 + 2.0 * h0);
        (w0 + w1) / (w0 / a + w1 / b)
    };
    let h = CANDIDATES[i + 1] - CANDIDATES[i];
    let (y0, y1, m0, m1) = (points[i], points[i + 1], slope(i) * h, slope(i + 1) * h);
    let at = |t: f64| {
        let (t2, t3) = (t * t, t * t * t);
        (2.0 * t3 - 3.0 * t2 + 1.0) * y0 + (t3 - 2.0 * t2 + t) * m0 + (-2.0 * t3 + 3.0 * t2) * y1 + (t3 - t2) * m1
    };
    let (mut lo, mut hi) = (0.0, 1.0);
    for _ in 0..40 {
        let mid = (lo + hi) * 0.5;
        if at(mid) < target {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    CANDIDATES[i] + h * (lo + hi) * 0.5
}

/// The gain the measured lanes give, if there is enough sound.
fn measured_gain(lanes: &[Lane], target: f64, loudest: bool) -> Option<f64> {
    let mut points = [0.0; K];
    for (k, p) in points.iter_mut().enumerate() {
        let g = pow(10.0, CANDIDATES[k] / 10.0);
        *p = loudness_of(&lanes.get(k + 1)?.sums, 1, g, loudest)?;
    }
    Some(gain_for(&points, target).clamp(-48.0, CANDIDATES[K - 1]))
}

impl Tool for Master {
    fn latency(&self) -> usize {
        match &self.low {
            Some(low) => low::latency(low.method, self.look, low.stage.detector_lag()) + if self.four.is_some() { self.look } else { 0 },
            None => latency_of_look(self.look, self.four.is_some()),
        }
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if crate::tools::reverb::space::planted::planted(crate::tools::reverb::space::planted::Fault::Leftover) {
            return;
        }
        if let Some(f) = &mut self.four {
            f.signal.clear();
            f.turns.iter_mut().for_each(Signal::clear);
            f.env.iter_mut().for_each(Envelope::clear);
            f.delay.iter_mut().for_each(Delay::clear);
        }
        self.fir_history.clear();
        self.fir_quiet = BAND_TAPS;
        self.plain.clear();
        self.detector.clear();
        self.out_delay.clear();
        self.env.iter_mut().for_each(Envelope::clear);
        self.apart = false;
        self.gains.fill(1.0);
        self.gain_at = 0;
        self.fast.clear();
        self.slow.clear();
        for c in &mut self.candidates {
            c.env.clear();
            c.band_env.iter_mut().for_each(Envelope::clear);
            c.sum_delay.clear();
            if let Some(t) = &mut c.trial {
                t.clear();
            }
        }
        if let Some(low) = &mut self.low {
            low.stage.clear();
            if let Some(split) = &mut low.split {
                split.signal.clear();
                split.turns.iter_mut().for_each(Signal::clear);
            }
        }
        self.steps_seen = 0;
        self.started = false;
    }
    fn update(&mut self, p: &Params) {
        self.ceiling_db = p.get(CEILING);
        self.true_peak = p.get(TRUE_PEAK) >= 0.5;
        self.ceiling = if self.true_peak {
            pow(10.0, self.ceiling_db / 20.0) * pow(10.0, -MARGIN_DB / 20.0)
        } else {
            pow(10.0, self.ceiling_db / 20.0) * 0.999999
        };
        let ms = p.get(RELEASE);
        let auto = p.get(AUTO_RELEASE) >= 0.5 || self.character != 0;
        let release = |ms: f64| {
            let quick = match (auto, self.character) {
                (false, _) => ms,
                (true, 0) => ms * 0.2,
                (true, 1) => ms * 0.35,
                (true, _) => ms * 0.6,
            };
            Release {
                fast: exp(-1.0 / (quick * 1e-3 * RATE)),
                slow_attack: if auto { time_coef(60.0, RATE) } else { 0.0 },
                slow_release: time_coef(ms * 5.0, RATE),
            }
        };
        self.release = release(ms);
        self.band_release = [0, 1, 2, 3].map(|b| release(ms * BAND_RELEASE[b]));
        if let Some(low) = &mut self.low {
            low.law = Law { ceiling: self.ceiling, soft: self.character == 2, knee_db: KNEE_DB, release: self.release, low_release: release(ms * 250.0 / 120.0), high_release: release(ms * 0.5) };
        }
        self.loudness_mode = p.get(MODE) >= 0.5;
        self.target_lufs = p.get(TARGET);
        self.loudest = p.get(MEASURE) >= 0.5;
    }

    fn unchanged(&mut self, slot: usize, piece: &mut [[f32; CHUNK]; 2], n: usize) -> bool {
        let bands = match &mut self.four {
            Some(f) => f.turns[slot].turn(&mut f.design, piece, n),
            None => false,
        };
        let apart = match self.low.as_mut().and_then(|low| low.split.as_mut()) {
            Some(split) => split.turns[slot].turn(&mut split.design, piece, n),
            None => false,
        };
        bands || apart
    }

    fn process(&mut self, io: &mut Io) {
        let replay = io.auto.replay;
        if self.loudness_mode {
            let stored = io.auto.lanes.get(1).and_then(|l| l.corr.first()).map(|&v| v as f64);
            if replay {
                if let Some(v) = stored {
                    // Values that arrive while playing are moved to, like the estimate.
                    if !self.started {
                        self.drive_db = v;
                    }
                    self.goal_db = v;
                }
            } else {
                if !self.started {
                    self.drive_db = stored.unwrap_or(0.0);
                    self.goal_db = self.drive_db;
                }
                // The running estimate: from what has been heard, once a second.
                let steps = io.auto.lanes.get(1).map_or(0, |l| l.sums.len());
                if steps >= self.steps_seen + 10 && steps >= 30 {
                    self.steps_seen = steps;
                    if let Some(v) = measured_gain(&io.auto.lanes, self.target_lufs, self.loudest) {
                        self.goal_db = v;
                    }
                }
            }
            self.started = true;
        }
        let measuring = self.loudness_mode && io.auto.recording();
        let link = io.params.get(LINK);
        let emphasis = io.params.get(EMPHASIS);
        let mut least = 1.0f64;
        let mut shown = 0.0;
        // The input with its drive first, so the four bands split a whole piece.
        let mut driven = [[0.0; CHUNK]; 2];
        let mut drives = [0.0; CHUNK];
        for i in 0..io.len() {
            let drive_db = if self.loudness_mode {
                if self.drive_db != self.goal_db {
                    // At most 6 dB a second while the estimate still moves.
                    let step = 6.0 / RATE;
                    self.drive_db += (self.goal_db - self.drive_db).clamp(-step, step);
                }
                self.drive_db
            } else {
                io.ramp(GAIN, i)
            };
            self.drive = gain_fast(drive_db);
            shown = drive_db;
            let mut x = [io.left[i] as f64, io.right[i] as f64];
            x = self.boost(x, emphasis);
            driven[0][i] = x[0] * self.drive;
            driven[1][i] = x[1] * self.drive;
            drives[i] = self.drive;
        }
        let mut tops = [0.0; CHUNK];
        let mut dries = [[0.0; CHUNK]; 2];
        let mut pieces: Bands = [[[0.0; CHUNK]; 2]; BANDS];
        if let Some(f) = &mut self.four {
            f.signal.run(&mut f.design, &driven, io.len(), &mut pieces);
        }
        let mut finishing = self.low.is_some().then(|| Piece { sound: [[0.0; CHUNK]; 2], bands: [[[0.0; 2]; 4]; CHUNK] });
        for i in 0..io.len() {
            self.drive = drives[i];
            let x = [driven[0][i], driven[1][i]];

            // Four-band limiting, then its sum goes on.
            let mut bands = [[0.0f64; 2]; 4];
            let y = match &mut self.four {
                None => x,
                Some(f) => {
                    let mut split = [[0.0; 2]; 4];
                    for b in 0..4 {
                        split[b] = [pieces[b][0][i], pieces[b][1][i]];
                    }
                    let mut sum = [0.0; 2];
                    for b in 0..4 {
                        let p = split[b][0].abs().max(split[b][1].abs());
                        let top = self.ceiling * gain_fast(-BAND_BELOW[b]);
                        let need = if p > top { top / p } else { 1.0 };
                        let g = f.env[b].push(need, &self.band_release[b]);
                        least = least.min(g);
                        let d = f.delay[b].tick(split[b]);
                        bands[b] = d;
                        sum[0] += d[0] * g;
                        sum[1] += d[1] * g;
                    }
                    sum
                }
            };

            // The band limit of version 1, or the same delay without it.
            self.fir_quiet = if y[0] == 0.0 && y[1] == 0.0 { self.fir_quiet.saturating_add(1) } else { 0 };
            let z = if self.true_peak && !self.full {
                self.fir_history.push(y);
                if self.fir_quiet < BAND_TAPS { super::dsp::dot_pair(&self.fir, self.fir_history.window()) } else { [0.0; 2] }
            } else {
                self.plain.tick(y)
            };
            let (l, r) = (z[0] as f32, z[1] as f32);
            let z = [l as f64, r as f64];
            if let Some(piece) = &mut finishing {
                (piece.sound[0][i], piece.sound[1][i]) = (z[0], z[1]);
                piece.bands[i] = bands;
                continue;
            }

            let size = self.gains.len();
            self.gains[self.gain_at] = self.drive;
            let lag = self.detector.lag();
            let gain_then = self.gains[(self.gain_at + size - lag) % size];
            let gain_out = self.gains[(self.gain_at + size - self.look - lag) % size];
            self.gain_at = (self.gain_at + 1) % size;

            // What leaves before the song starts is cut off, so the peaks at
            // the first samples are those of a signal that starts there.
            let cut = io.frame + ((i + self.look + lag) as i64) < 0;
            self.detector.push(if cut { [0.0; 2] } else { z });
            // The signal already carries the drive, so the peaks do too.
            let skip_below = if measuring { self.ceiling * 0.794 * gain_then / gain_fast(CANDIDATES[K - 1]).max(gain_then) } else if self.character == 2 { self.ceiling * 0.794 } else { self.ceiling };
            let p = if self.true_peak { self.detector.peaks(skip_below) } else { self.detector.sample_peaks() };
            let linked = self.need(p[0].max(p[1]));
            let need = if link >= 1.0 {
                [linked; 2]
            } else {
                let own = [self.need(p[0]), self.need(p[1])];
                [0, 1].map(|c| own[c] * gain_fast(link * db_fast(linked / own[c])).min(1.0))
            };
            // With the sides linked one envelope serves both; unlinking carries it over.
            let apart = link < 1.0;
            if apart && !self.apart {
                let (first, second) = self.env.split_at_mut(1);
                second[0].copy_from(&first[0]);
            }
            self.apart = apart;
            let first = self.env[0].push(need[0], &self.release);
            let g = [first, if apart { self.env[1].push(need[1], &self.release) } else { first }];
            least = least.min(g[0]).min(g[1]);
            let d = self.out_delay.tick(z);
            let out = [0, 1].map(|c| if g[c] == 1.0 { d[c] as f32 } else { (d[c] * g[c]) as f32 });
            io.left[i] = out[0];
            io.right[i] = out[1];

            if measuring {
                // The same stage at every candidate gain, on the sound without the drive.
                let peak = p[0].max(p[1]) / gain_then;
                let dry = [d[0] / gain_out, d[1] / gain_out];
                if self.four.is_none() {
                    tops[i] = peak;
                    dries[0][i] = dry[0];
                    dries[1][i] = dry[1];
                } else {
                    for k in 0..K {
                        let c = &mut self.candidates[k];
                        let cg = c.gain;
                        let mut before = [0.0; 2];
                        let mut sum = [0.0; 2];
                        for b in 0..4 {
                            let band = [bands[b][0] / self.drive, bands[b][1] / self.drive];
                            // The band envelope looks ahead: its input is the band before its delay.
                            let p = (bands[b][0].abs().max(bands[b][1].abs())) / self.drive * cg;
                            let top = self.ceiling * gain_fast(-BAND_BELOW[b]);
                            let need = if p > top { top / p } else { 1.0 };
                            let g = c.band_env[b].push(need, &self.band_release[b]);
                            before[0] += band[0];
                            before[1] += band[1];
                            sum[0] += band[0] * g;
                            sum[1] += band[1] * g;
                        }
                        let peak = sum[0].abs().max(sum[1].abs()) * cg;
                        let need = self.need(peak);
                        let c = &mut self.candidates[k];
                        let g = c.env.push(need, &self.release);
                        let late = c.sum_delay.tick(sum);
                        let after = [late[0] * g, late[1] * g];
                        io.auto.record(k + 1, i, (before[0] as f32, before[1] as f32), (after[0] as f32, after[1] as f32));
                    }
                }
            }
        }
        if let Some(piece) = &mut finishing {
            self.finish_low(io, piece, &drives, measuring, link, &mut least);
        }
        if measuring && self.four.is_none() && self.low.is_none() {
            let n = io.len();
            let mut before = [[0.0f32; CHUNK]; 2];
            for c in 0..2 {
                for i in 0..n {
                    before[c][i] = dries[c][i] as f32;
                }
            }
            let mut candidates = core::mem::take(&mut self.candidates);
            for (k, candidate) in candidates.iter_mut().enumerate() {
                let mut after = [[0.0f32; CHUNK]; 2];
                for i in 0..n {
                    let g = candidate.env.push(self.need(tops[i] * candidate.gain), &self.release);
                    after[0][i] = (dries[0][i] * g) as f32;
                    after[1][i] = (dries[1][i] * g) as f32;
                }
                io.auto.record_piece(k + 1, &before[0][..n], &before[1][..n], &after[0][..n], &after[1][..n]);
            }
            self.candidates = candidates;
        }
        io.meters[0] = if least < 1.0 { -db_fast(least) as f32 } else { 0.0 };
        io.meters[1] = shown as f32;
        #[cfg(test)]
        crate::tools::reverb::space::planted::spoil(io);
    }

    /// Driving by loudness, what comes after hears the stored drive.
    fn measures_twice(&self, params: &Params) -> bool {
        params.get(MODE) >= 0.5
    }

    fn solve(&mut self, auto: &mut AutoBus) {
        if !self.loudness_mode {
            return;
        }
        let steps = auto.lanes.get(1).map_or(0, |l| l.sums.len());
        let Some(gain) = measured_gain(&auto.lanes, self.target_lufs, self.loudest) else { return };
        if let Some(lane) = auto.lanes.get_mut(1) {
            lane.store(&vec![gain as f32; steps], &vec![-70.0; steps], &[], &[]);
        }
    }
}

/// Version 4: version 3 with the last stage that keeps low notes clean.
pub const DEF_4: Def = Def { version: 4, controls: CONTROLS_4, make: make_low, ..DEF };

/// Version 4 as the song's own ceiling.
pub static CEILING_4: Def = Def { auto: Auto { level: false, default_on: false, lanes: 0 }, ..DEF_4 };

fn make(params: &Params) -> Box<dyn Tool> {
    build(params, false, None)
}

fn make_full(params: &Params) -> Box<dyn Tool> {
    build(params, true, None)
}

fn make_low(params: &Params) -> Box<dyn Tool> {
    build(params, true, Some(Method::from_choice(params.get(LOW_END))))
}

fn build(params: &Params, full: bool, method: Option<Method>) -> Box<dyn Tool> {
    let look = look_samples(params.get(LOOKAHEAD));
    let four = params.get(BANDS_CHOICE) >= 0.5;
    let character = params.get(CHARACTER) as usize;
    let ramp = if character == 1 { (look + 1) / 4 } else { look + 1 };
    let detector = Detector::new(if full { wide_kernel() } else { kernel() });
    // What leaves the input stage is delayed by this much before the detector.
    let held = if full { 0 } else { (BAND_TAPS - 1) / 2 };
    let delay = look + detector.lag();
    // Punch moves late: the gain's two runs take only the last quarter.
    let rise = if character == 1 { look / 4 } else { look };
    let low = method.map(|method| {
        let split = (method == Method::Apart).then(|| {
            let mut design = Design::new(false);
            design.set(2, &[low::SPLIT_HZ, SPLITS[1], SPLITS[2], SPLITS[3], SPLITS[4]], 4, false);
            let signal = Signal::new(&design);
            let turns = Signal::turns(&design);
            LowSplit { design, signal, turns }
        });
        Box::new(Low { method, stage: LowStage::new(method, look, rise), law: Law::default(), split })
    });
    let envelope = || Envelope::new(look, ramp);
    let four_bands = four.then(|| {
        let mut design = Design::new(false);
        design.set(4, &SPLITS, 4, false);
        let signal = Signal::new(&design);
        let turns = Signal::turns(&design);
        Box::new(FourBands { design, signal, turns, env: [envelope(), envelope(), envelope(), envelope()], delay: [Delay::new(look), Delay::new(look), Delay::new(look), Delay::new(look)] })
    });
    let candidates = CANDIDATES
        .iter()
        .map(|&db| Candidate {
            gain: gain_fast(db),
            env: envelope(),
            band_env: [envelope(), envelope(), envelope(), envelope()],
            sum_delay: Delay::new(if four { look } else { 0 }),
            trial: method.map(|method| Box::new(Trial::new(method, look, rise))),
        })
        .collect();
    let mut t = Box::new(Master {
        look,
        character,
        four: four_bands,
        full,
        low,
        fir: band(),
        fir_history: History::new(BAND_TAPS),
        fir_quiet: BAND_TAPS,
        plain: Delay::new(held),
        detector,
        out_delay: Delay::new(delay),
        env: [envelope(), envelope()],
        apart: false,
        gains: vec![1.0; delay + 1],
        gain_at: 0,
        fast: Follower::new(0.3, 8.0),
        slow: Follower::new(25.0, 150.0),
        candidates,
        ceiling: 1.0,
        ceiling_db: 0.0,
        release: Release::default(),
        band_release: [Release::default(); 4],
        loudness_mode: false,
        true_peak: true,
        target_lufs: -14.0,
        loudest: false,
        drive_db: 0.0,
        goal_db: 0.0,
        drive: 1.0,
        steps_seen: 0,
        started: false,
    });
    t.reset();
    t.update(params);
    t
}

pub const DEF: Def = Def {
    kind: "paw:limit",
    version: 2,
    label: "Limiter",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["reduction_db", "gain_db"],
    auto: Auto { level: false, default_on: false, lanes: K },
    make,
};

/// Version 3: version 2 without its low-pass at 0.45 of the sample rate
/// (-10.9 dB at 22 kHz).
pub const DEF_3: Def = Def { version: 3, make: make_full, ..DEF };

/// Version 3 as the song's own ceiling, which never measures a loudness.
pub static CEILING_3: Def = Def { auto: Auto { level: false, default_on: false, lanes: 0 }, ..DEF_3 };
