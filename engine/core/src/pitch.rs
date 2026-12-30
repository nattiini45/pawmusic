//! The pitch of one sung line, and the notes in it.
//!
//! Frame estimates follow Boersma's autocorrelation method with a best path
//! through the candidates (P. Boersma, "Accurate short-term analysis of the
//! fundamental frequency ...", IFA Proceedings 17, 1993). Notes are found by
//! fitting steps to the smoothed contour (optimal partitioning, Jackson et al.,
//! IEEE Signal Processing Letters 12, 2005).

use crate::math::{cos, exp, log2_fast, sqrt, PI};
use crate::stft::Fft;

pub const RATE: f64 = 48000.0;
/// One frame every 5 ms.
pub const HOP: usize = 240;
/// 60 ms: more than three periods of the lowest note.
const WINDOW: usize = 2880;
const SIZE: usize = 4096;
pub const FMIN: f64 = 60.0;
pub const FMAX: f64 = 1100.0;

const VOICING_THRESHOLD: f64 = 0.45;
const SILENCE_THRESHOLD: f64 = 0.03;
const OCTAVE_COST: f64 = 0.01;
/// Boersma's costs are per 10 ms; frames here are 5 ms apart.
const OCTAVE_JUMP_COST: f64 = 0.35 * 2.0;
const VOICING_COST: f64 = 0.14 * 2.0;
const CANDIDATES: usize = 6;
/// Of those, the best ones get their lag to a fraction of a sample.
const REFINED: usize = 3;

/// Frames at each end of a voiced stretch that are checked for a leap, and the
/// semitones between two frames that count as one.
const EDGE: usize = 6;
const EDGE_LEAP: f64 = 0.6;
/// Frames of voicing gap that don't end a phrase.
const BRIDGE: usize = 4;
/// What one more note costs, in squared semitones times frames.
const NOTE_PENALTY: f64 = 6.0;
const MIN_NOTE: usize = 10;
/// Shorter than this many frames, a stretch an octave from its neighbour is the
/// voice starting or ending creaky (every other pulse weak), not a note.
const CREAK: usize = 30;
/// Shorter than this many frames and over an octave from the take's middle, a
/// voiced stretch on its own is a noise, not a note.
const BURST: usize = 24;
const MAX_FIT: usize = 1600;
/// Smoothing before the notes are fitted: one slow vibrato cycle.
const SMOOTH: usize = 36;

#[derive(Clone, Debug, PartialEq)]
pub struct Note {
    /// First and last sample (exclusive).
    pub a: usize,
    pub b: usize,
    /// The note sung, as a MIDI number with fraction.
    pub pitch: f64,
}

#[derive(Clone, Debug, Default)]
pub struct Analysis {
    /// Sung pitch per frame as a MIDI number; NaN where nothing is voiced.
    /// Frame `i` is centred on sample `i * HOP`.
    pub midi: Vec<f64>,
    pub rms_db: Vec<f64>,
    pub notes: Vec<Note>,
}

pub fn midi_of(hz: f64) -> f64 {
    69.0 + 12.0 * log2_fast(hz / 440.0)
}

pub fn hz_of(midi: f64) -> f64 {
    440.0 * crate::math::pow(2.0, (midi - 69.0) / 12.0)
}

struct Acf {
    fft: Fft,
    window: Vec<f64>,
    /// The window's autocorrelation at whole lags, against its value at 0.
    window_at: Vec<f64>,
    re: Vec<f64>,
    im: Vec<f64>,
    power: Vec<f64>,
}

/// r(lag) for a fractional lag, from a power spectrum (Wiener and Khinchin).
fn lag_sum(power: &[f64], lag: f64) -> f64 {
    let step = 2.0 * PI * lag / SIZE as f64;
    let c = cos(step);
    // cos(k * step) by the Chebyshev recurrence.
    let (mut before, mut now) = (c, 1.0);
    let mut sum = 0.0;
    let half = SIZE / 2;
    for (k, p) in power.iter().enumerate().take(half + 1) {
        let weight = if k == 0 || k == half { 1.0 } else { 2.0 };
        sum += weight * p * now;
        let next = 2.0 * c * now - before;
        before = now;
        now = next;
    }
    sum / SIZE as f64
}

impl Acf {
    fn new() -> Acf {
        let fft = Fft::new(SIZE);
        let window: Vec<f64> = (0..WINDOW).map(|i| 0.5 - 0.5 * cos(2.0 * PI * (i as f64 + 0.5) / WINDOW as f64)).collect();
        let mut re = vec![0.0; SIZE];
        let mut im = vec![0.0; SIZE];
        re[..WINDOW].copy_from_slice(&window);
        fft.forward(&mut re, &mut im);
        let window_power: Vec<f64> = re.iter().zip(&im).take(SIZE / 2 + 1).map(|(a, b)| a * a + b * b).collect();
        let window_r0 = lag_sum(&window_power, 0.0);
        let window_at = (0..=(RATE / FMIN) as usize + 1).map(|lag| lag_sum(&window_power, lag as f64) / window_r0).collect();
        Acf { fft, window, window_at, re, im, power: vec![0.0; SIZE / 2 + 1] }
    }

    /// The candidates of one frame as (MIDI, strength); returns the local peak.
    fn frame(&mut self, x: &[f32], centre: usize, out: &mut Vec<(f64, f64)>) -> f64 {
        out.clear();
        let from = centre as i64 - WINDOW as i64 / 2;
        let at = |i: usize| -> f64 {
            let j = from + i as i64;
            if j < 0 || j >= x.len() as i64 { 0.0 } else { x[j as usize] as f64 }
        };
        let mean = (0..WINDOW).map(at).sum::<f64>() / WINDOW as f64;
        let mut peak = 0.0f64;
        for i in 0..SIZE {
            let v = if i < WINDOW { at(i) - mean } else { 0.0 };
            if i < WINDOW {
                peak = peak.max(v.abs());
            }
            self.re[i] = if i < WINDOW { v * self.window[i] } else { 0.0 };
            self.im[i] = 0.0;
        }
        self.fft.forward(&mut self.re, &mut self.im);
        for k in 0..=SIZE / 2 {
            self.power[k] = self.re[k] * self.re[k] + self.im[k] * self.im[k];
        }
        // The autocorrelation of all lags at once: the transform of the power spectrum.
        for k in 0..SIZE {
            self.re[k] = self.power[if k <= SIZE / 2 { k } else { SIZE - k }];
            self.im[k] = 0.0;
        }
        // Real and even, so the forward transform is the inverse times the length.
        self.fft.forward(&mut self.re, &mut self.im);
        self.re.iter_mut().for_each(|v| *v /= SIZE as f64);
        let r0 = self.re[0];
        if r0 <= 1e-12 {
            return peak;
        }
        let lo = (RATE / FMAX) as usize;
        let hi = (RATE / FMIN) as usize;
        let mut around = [0.0f64; 3];
        let mut rough: Vec<(f64, usize)> = Vec::new();
        for lag in lo..=hi {
            let (a, b, c) = (self.re[lag - 1], self.re[lag], self.re[lag + 1]);
            if b > a && b >= c && b > 0.0 {
                let strength = (b / r0 / self.window_at[lag]).min(1.0) - OCTAVE_COST * log2_fast(FMIN / RATE * lag as f64);
                rough.push((strength, lag));
            }
        }
        rough.sort_by(|a, b| b.0.total_cmp(&a.0));
        rough.truncate(CANDIDATES);
        // The window's own autocorrelation is smooth: three table values do.
        let shape = |acf: &Acf, t: f64| {
            let i = (t as usize).clamp(1, acf.window_at.len() - 2);
            let (a, b, c) = (acf.window_at[i - 1], acf.window_at[i], acf.window_at[i + 1]);
            let x = t - i as f64;
            b + 0.5 * x * (c - a + x * (a - 2.0 * b + c))
        };
        for (rank, &(_, lag)) in rough.iter().enumerate() {
            // Fit a parabola to the true values around the peak, twice.
            let mut at = lag as f64;
            let mut value = 0.0;
            let steps: &[f64] = match rank {
                0 => &[0.5, 0.1],
                r if r < REFINED => &[0.5],
                _ => &[],
            };
            for &step in steps {
                for (slot, k) in around.iter_mut().zip([-1.0, 0.0, 1.0]) {
                    let t = at + k * step;
                    *slot = lag_sum(&self.power, t) / r0 / shape(self, t);
                }
                let [a, b, c] = around;
                let bend = a - 2.0 * b + c;
                let shift = if bend < 0.0 { (0.5 * (a - c) / bend).clamp(-1.0, 1.0) } else { 0.0 };
                value = b - 0.25 * (a - c) * shift;
                at += shift * step;
            }
            if steps.is_empty() {
                let n = |l: usize| self.re[l] / r0 / self.window_at[l];
                let (a, b, c) = (n(lag - 1), n(lag), n(lag + 1));
                let bend = a - 2.0 * b + c;
                let shift = if bend < 0.0 { (0.5 * (a - c) / bend).clamp(-0.5, 0.5) } else { 0.0 };
                value = b - 0.25 * (a - c) * shift;
                at += shift;
            }
            let r = value.min(1.0);
            let hz = RATE / at;
            if !(FMIN * 0.98..=FMAX * 1.02).contains(&hz) {
                continue;
            }
            let strength = r - OCTAVE_COST * log2_fast(FMIN / RATE * at);
            out.push((midi_of(hz), strength));
        }
        peak
    }
}

/// The best path through the candidates of all frames.
fn path(frames: &[Vec<(f64, f64)>]) -> Vec<f64> {
    let n = frames.len();
    let mut back: Vec<Vec<usize>> = Vec::with_capacity(n);
    let mut score: Vec<f64> = frames.first().map(|c| c.iter().map(|x| x.1).collect()).unwrap_or_default();
    back.push(vec![0; score.len()]);
    for i in 1..n {
        let mut next = Vec::with_capacity(frames[i].len());
        let mut from = Vec::with_capacity(frames[i].len());
        for &(midi, strength) in &frames[i] {
            let mut best = (f64::NEG_INFINITY, 0);
            for (k, &(before, _)) in frames[i - 1].iter().enumerate() {
                let cost = match (before.is_nan(), midi.is_nan()) {
                    (true, true) => 0.0,
                    (false, false) => OCTAVE_JUMP_COST * (midi - before).abs() / 12.0,
                    _ => VOICING_COST,
                };
                let s = score[k] - cost;
                if s > best.0 {
                    best = (s, k);
                }
            }
            next.push(best.0 + strength);
            from.push(best.1);
        }
        score = next;
        back.push(from);
    }
    let mut out = vec![f64::NAN; n];
    if n == 0 {
        return out;
    }
    let mut k = (0..score.len()).max_by(|&a, &b| score[a].total_cmp(&score[b])).unwrap_or(0);
    for i in (0..n).rev() {
        out[i] = frames[i][k].0;
        k = back[i][k];
    }
    out
}

/// Voiced stretches as frame ranges, short gaps bridged.
pub fn runs(midi: &[f64]) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::new();
    for (i, m) in midi.iter().enumerate() {
        if m.is_nan() {
            continue;
        }
        match out.last_mut() {
            Some(last) if i - last.1 <= BRIDGE => last.1 = i + 1,
            _ => out.push((i, i + 1)),
        }
    }
    out
}

/// The contour of one run with its gaps filled in a straight line.
pub fn filled(midi: &[f64]) -> Vec<f64> {
    let mut out = midi.to_vec();
    let mut i = 0;
    while i < out.len() {
        if out[i].is_nan() {
            let start = i;
            while i < out.len() && out[i].is_nan() {
                i += 1;
            }
            let a = if start > 0 { out[start - 1] } else if i < out.len() { out[i] } else { 0.0 };
            let b = if i < out.len() { out[i] } else { a };
            for k in start..i {
                out[k] = a + (b - a) * (k - start + 1) as f64 / (i - start + 1) as f64;
            }
        } else {
            i += 1;
        }
    }
    out
}

/// A centred moving average that shrinks evenly at both ends.
pub fn smoothed(x: &[f64], width: usize) -> Vec<f64> {
    let n = x.len();
    let mut sum = vec![0.0; n + 1];
    for (i, v) in x.iter().enumerate() {
        sum[i + 1] = sum[i] + v;
    }
    (0..n)
        .map(|i| {
            let half = (width / 2).min(i).min(n - 1 - i);
            (sum[i + half + 1] - sum[i - half]) / (2 * half + 1) as f64
        })
        .collect()
}

/// Where the notes of one run begin (frame offsets, without 0).
fn fit_steps(y: &[f64]) -> Vec<usize> {
    let n = y.len();
    let mut sum = vec![0.0; n + 1];
    let mut square = vec![0.0; n + 1];
    for i in 0..n {
        sum[i + 1] = sum[i] + y[i];
        square[i + 1] = square[i] + y[i] * y[i];
    }
    let spread = |i: usize, j: usize| {
        let s = sum[j] - sum[i];
        (square[j] - square[i]) - s * s / (j - i) as f64
    };
    let mut best = vec![f64::INFINITY; n + 1];
    let mut from = vec![0usize; n + 1];
    best[0] = -NOTE_PENALTY;
    for j in MIN_NOTE.min(n)..=n {
        for i in j.saturating_sub(MAX_FIT)..=j.saturating_sub(MIN_NOTE) {
            let c = best[i] + spread(i, j) + NOTE_PENALTY;
            if c < best[j] {
                best[j] = c;
                from[j] = i;
            }
        }
    }
    let mut cuts = Vec::new();
    let mut j = n;
    while j > 0 {
        j = from[j];
        if j > 0 {
            cuts.push(j);
        }
    }
    cuts.reverse();
    cuts
}

/// A short step on the way from one note to the next is the slide between them,
/// not a note: it goes, and the two meet where the line crosses their middle.
fn drop_slides(line: &[f64], cuts: &mut Vec<usize>) {
    let mut i = 0;
    while i + 1 < cuts.len() {
        let (from, to) = (cuts[i], cuts[i + 1]);
        let before = median(&line[if i > 0 { cuts[i - 1] } else { 0 }..from]);
        let after = median(&line[to..cuts.get(i + 2).copied().unwrap_or(line.len())]);
        let here = median(&line[from..to]);
        let between = (here - before) * (after - here) > 0.0;
        if to - from < SMOOTH && between {
            let middle = 0.5 * (before + after);
            let cross = (from..to).find(|&f| (line[f] - middle) * (after - before) >= 0.0).unwrap_or(to);
            cuts[i] = cross;
            cuts.remove(i + 1);
        } else {
            i += 1;
        }
    }
}

/// Frames where the voice is struck again on the same pitch: a clear dip in level.
fn dips(rms: &[f64]) -> Vec<usize> {
    let mut out = Vec::new();
    let reach = 30;
    for i in MIN_NOTE..rms.len().saturating_sub(MIN_NOTE) {
        let lowest = (i.saturating_sub(3)..(i + 4).min(rms.len())).all(|k| rms[i] <= rms[k]);
        if !lowest {
            continue;
        }
        let left = rms[i.saturating_sub(reach)..i].iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        let right = rms[i + 1..(i + reach + 1).min(rms.len())].iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        if left - rms[i] >= 8.0 && right - rms[i] >= 8.0 && out.last().is_none_or(|&l| i - l >= MIN_NOTE) {
            out.push(i);
        }
    }
    out
}

pub fn median(x: &[f64]) -> f64 {
    let mut v: Vec<f64> = x.iter().cloned().filter(|v| !v.is_nan()).collect();
    if v.is_empty() {
        return f64::NAN;
    }
    v.sort_by(f64::total_cmp);
    let n = v.len();
    if n % 2 == 1 { v[n / 2] } else { 0.5 * (v[n / 2 - 1] + v[n / 2]) }
}

fn notes(midi: &[f64], rms: &[f64], samples: usize) -> Vec<Note> {
    let mut out = Vec::new();
    for (a, b) in runs(midi) {
        if b - a < MIN_NOTE {
            continue;
        }
        let line = filled(&midi[a..b]);
        let soft = smoothed(&line, SMOOTH);
        let struck = dips(&rms[a..b]);
        let mut cuts = fit_steps(&soft);
        drop_slides(&line, &mut cuts);
        // A step that only follows the wobble of one note is not a new note.
        let mut edges = vec![0];
        edges.append(&mut cuts);
        edges.push(b - a);
        let mut keep = vec![0];
        for w in 1..edges.len() - 1 {
            let last = *keep.last().unwrap();
            let left = median(&line[last..edges[w]]);
            let right = median(&line[edges[w]..edges[w + 1]]);
            if (left - right).abs() >= 0.6 {
                keep.push(edges[w]);
            }
        }
        for s in struck {
            if keep.iter().all(|&k| k.abs_diff(s) >= MIN_NOTE) && (b - a) - s >= MIN_NOTE {
                keep.push(s);
            }
        }
        keep.sort_unstable();
        keep.push(b - a);
        let mut parts: Vec<(usize, usize, f64)> = keep
            .windows(2)
            .map(|w| {
                let (i, j) = (w[0], w[1]);
                // The glide into and out of a note is not the note.
                let trim = ((j - i) / 5).min(8);
                (i, j, median(&line[i + trim..j - trim]))
            })
            .collect();
        join_creaks(&mut parts);
        let edge = |f: usize| (f * HOP).saturating_sub(HOP / 2).min(samples);
        out.extend(parts.into_iter().map(|(i, j, pitch)| Note { a: edge(a + i), b: edge(a + j), pitch }));
    }
    let long = |n: &Note| n.b - n.a >= BURST * HOP;
    let middle = median(&out.iter().filter(|n| long(n)).map(|n| n.pitch).collect::<Vec<_>>());
    out.retain(|n| long(n) || !((n.pitch - middle).abs() > 12.0));
    out
}

/// A short part an octave from the longer part beside it belongs to that part.
fn join_creaks(parts: &mut Vec<(usize, usize, f64)>) {
    let mut k = 0;
    while k < parts.len() {
        let (i, j, pitch) = parts[k];
        let octave_of = |n: usize| {
            let (a, b, other) = parts[n];
            let apart = (pitch - other).abs();
            b - a > j - i && ((apart - 12.0).abs() < 1.5 || (apart - 24.0).abs() < 1.5)
        };
        let after = (k + 1 < parts.len() && octave_of(k + 1)).then_some(k + 1);
        let into = after.or_else(|| (k > 0 && octave_of(k - 1)).then(|| k - 1));
        match into {
            Some(n) if j - i < CREAK => {
                parts[n].0 = parts[n].0.min(i);
                parts[n].1 = parts[n].1.max(j);
                parts.remove(k);
                k = 0;
            }
            _ => k += 1,
        }
    }
}

/// Pitch and notes of a mono signal at 48 kHz.
/// At the first and last frames of a voiced stretch the window is half silent
/// and can read a wrong pitch. A voice doesn't leap there between two frames, so
/// such a frame takes its inner neighbour's pitch.
fn steady_edges(midi: &mut [f64]) {
    let mut i = 0;
    while i < midi.len() {
        if midi[i].is_nan() {
            i += 1;
            continue;
        }
        let mut j = i;
        while j < midi.len() && !midi[j].is_nan() {
            j += 1;
        }
        if j - i > 2 * EDGE {
            // From the inside out: after the first leap everything further out is held.
            for (inner, step) in [(i + EDGE, -1i64), (j - 1 - EDGE, 1)] {
                let mut last = midi[inner];
                let mut held = false;
                for k in 1..=EDGE {
                    let f = (inner as i64 + step * k as i64) as usize;
                    held |= (midi[f] - last).abs() > EDGE_LEAP;
                    if held {
                        midi[f] = last;
                    }
                    last = midi[f];
                }
            }
        }
        i = j;
    }
}

pub fn analyze(mono: &[f32]) -> Analysis {
    let count = mono.len().div_ceil(HOP);
    let mut acf = Acf::new();
    let mut candidates: Vec<Vec<(f64, f64)>> = Vec::with_capacity(count);
    let mut peaks = Vec::with_capacity(count);
    let mut rms_db = Vec::with_capacity(count);
    let mut scratch = Vec::new();
    for i in 0..count {
        let centre = i * HOP;
        let from = centre.saturating_sub(HOP);
        let to = (centre + HOP).min(mono.len());
        let power = mono[from..to].iter().map(|&v| v as f64 * v as f64).sum::<f64>() / (to - from).max(1) as f64;
        rms_db.push(10.0 * crate::math::log10(power + 1e-12));
        let peak = acf.frame(mono, centre, &mut scratch);
        candidates.push(scratch.clone());
        peaks.push(peak);
    }
    let loudest = peaks.iter().cloned().fold(0.0f64, f64::max).max(1e-9);
    for (list, peak) in candidates.iter_mut().zip(&peaks) {
        let quiet = (peak / loudest) / (SILENCE_THRESHOLD / (1.0 + VOICING_THRESHOLD));
        list.push((f64::NAN, VOICING_THRESHOLD + (2.0 - quiet).max(0.0)));
    }
    let mut midi = path(&candidates);
    steady_edges(&mut midi);
    let notes = notes(&midi, &rms_db, mono.len());
    Analysis { midi, rms_db, notes }
}

/// The value of a per-frame curve at a sample, in a straight line between frames.
pub fn at_sample(curve: &[f64], sample: f64) -> f64 {
    if curve.is_empty() {
        return 0.0;
    }
    let x = (sample / HOP as f64).clamp(0.0, (curve.len() - 1) as f64);
    let i = x as usize;
    let j = (i + 1).min(curve.len() - 1);
    curve[i] + (curve[j] - curve[i]) * (x - i as f64)
}

/// How far a glide has come `t_ms` after it began, with time constant `speed_ms`.
pub fn glide(t_ms: f64, speed_ms: f64) -> f64 {
    if speed_ms <= 0.0 { 1.0 } else { 1.0 - exp(-t_ms.max(0.0) / speed_ms) }
}

/// Period in samples of a MIDI pitch.
pub fn period(midi: f64) -> f64 {
    RATE / hz_of(midi)
}

/// Root mean square of a slice, for tests and level checks.
pub fn rms(x: &[f32]) -> f64 {
    sqrt(x.iter().map(|&v| v as f64 * v as f64).sum::<f64>() / x.len().max(1) as f64)
}
