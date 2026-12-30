//! Which method suits a recording: drums, one sung voice, or everything else
//! (chords, mixes and played lines). Heard from up to ten seconds of it: the
//! share that hits rather than rings (`split`), how much of the sound one
//! tracked pitch explains, and whether that pitch moves and holds like a voice
//! or stands still and dies away like a string.

use super::{split, Pair, Span};
use crate::math::{log2_fast, sqrt};
use crate::pitch::{self, Analysis, HOP, RATE};
use crate::stft::Fft;

/// Four windows of two and a half seconds, the loudest of each quarter.
const PIECE: usize = 120_000;
const SPLIT: split::Settings = split::Settings { span: 31, margin: 1.6 };

fn excerpt(audio: &[f32]) -> Pair {
    let frames = audio.len() / 2;
    let channel = |c: usize, from: usize, to: usize| audio[2 * from..2 * to].iter().skip(c).step_by(2).copied();
    if frames <= 4 * PIECE {
        return [channel(0, 0, frames).collect(), channel(1, 0, frames).collect()];
    }
    let mut out: Pair = [Vec::new(), Vec::new()];
    for quarter in 0..4 {
        let (low, high) = (quarter * frames / 4, (quarter + 1) * frames / 4);
        let energy = |from: usize| audio[2 * from..2 * (from + PIECE).min(high)].iter().map(|&v| v as f64 * v as f64).sum::<f64>();
        let best = (low..high.saturating_sub(PIECE).max(low + 1))
            .step_by(PIECE / 2)
            .fold((low, -1.0), |best, from| {
                let e = energy(from);
                if e > best.1 { (from, e) } else { best }
            })
            .0;
        for c in 0..2 {
            out[c].extend(channel(c, best, (best + PIECE).min(frames)));
        }
    }
    out
}

pub struct Features {
    /// Energy share that only hits.
    pub hits: f64,
    /// Share of the loud frames with a tracked pitch.
    pub voiced: f64,
    /// Share of those frames where that pitch explains at least 85 % of the sound.
    pub one: f64,
    /// Median pitch movement within 200 ms, in cents, the slide taken out.
    pub movement: f64,
    /// Median level change within a held 200 ms, dB per second.
    pub decay: f64,
}

fn median_or(mut v: Vec<f64>, empty: f64) -> f64 {
    if v.is_empty() {
        return empty;
    }
    v.sort_by(f64::total_cmp);
    v[v.len() / 2]
}

/// How much of the frame at `centre` lies on the harmonics of `midi`.
fn explained(mono: &[f32], centre: usize, midi: f64, fft: &Fft) -> Option<f64> {
    const SIZE: usize = 8192;
    let from = centre.checked_sub(SIZE / 2)?;
    if from + SIZE > mono.len() {
        return None;
    }
    let mut re: Vec<f64> = (0..SIZE).map(|i| mono[from + i] as f64 * (0.5 - 0.5 * crate::math::cos(2.0 * crate::math::PI * i as f64 / SIZE as f64))).collect();
    let mut im = vec![0.0; SIZE];
    fft.forward(&mut re, &mut im);
    let f0 = pitch::hz_of(midi);
    let top = (f0 * 10.4).min(8000.0);
    let (mut near, mut all) = (0.0, 0.0);
    for k in 0..SIZE / 2 {
        let f = k as f64 * RATE / SIZE as f64;
        if f <= 60.0 || f >= top {
            continue;
        }
        let power = re[k] * re[k] + im[k] * im[k];
        all += power;
        let h = crate::math::round(f / f0).max(1.0);
        if h <= 10.0 && ((1200.0 * log2_fast(f / (h * f0))).abs() < 35.0 || (f - h * f0).abs() < 12.0) {
            near += power;
        }
    }
    Some(near / all.max(1e-12))
}

/// Movement in cents and level change of one window of `w` voiced frames.
fn held(midi: &[f64], level: &[f64]) -> (f64, f64) {
    let n = midi.len() as f64;
    let mean_t = (n - 1.0) / 2.0;
    let slope = |y: &[f64]| {
        let mean = y.iter().sum::<f64>() / n;
        let (mut both, mut own) = (0.0, 0.0);
        for (i, v) in y.iter().enumerate() {
            let t = i as f64 - mean_t;
            both += t * (v - mean);
            own += t * t;
        }
        (mean, both / own)
    };
    let (mean, a) = slope(midi);
    let spread = midi.iter().enumerate().map(|(i, v)| (v - mean - a * (i as f64 - mean_t)) * (v - mean - a * (i as f64 - mean_t))).sum::<f64>() / n;
    let (_, b) = slope(level);
    (100.0 * sqrt(spread), b * RATE / HOP as f64)
}

pub fn features(audio: &[f32]) -> Features {
    let x = excerpt(audio);
    let n = x[0].len();
    let parts = split::split(&Span::whole(&x), n, &SPLIT, 0, n);
    let energy = |p: &Pair| p.iter().flatten().map(|&v| v as f64 * v as f64).sum::<f64>();
    let hits = energy(&parts.hitting.take(0, n)) / energy(&x).max(1e-12);
    let mono: Vec<f32> = x[0].iter().zip(&x[1]).map(|(l, r)| 0.5 * (l + r)).collect();
    let a: Analysis = pitch::analyze(&mono);
    let top = a.rms_db.iter().fold(f64::NEG_INFINITY, |m, &v| m.max(v));
    let fft = Fft::new(8192);
    let (mut loud, mut voiced, mut frames, mut one) = (0usize, 0usize, 0usize, 0usize);
    for i in (0..a.midi.len()).step_by(10) {
        if a.rms_db[i] <= top - 35.0 {
            continue;
        }
        loud += 1;
        if a.midi[i].is_nan() {
            continue;
        }
        voiced += 1;
        if let Some(share) = explained(&mono, i * HOP, a.midi[i], &fft) {
            frames += 1;
            one += usize::from(share >= 0.85);
        }
    }
    let (mut movement, mut decay) = (Vec::new(), Vec::new());
    for i in (0..a.midi.len().saturating_sub(40)).step_by(20) {
        let w = &a.midi[i..i + 40];
        if w.iter().all(|v| !v.is_nan()) {
            let (m, d) = held(w, &a.rms_db[i..i + 40]);
            movement.push(m);
            decay.push(d);
        }
    }
    Features {
        hits,
        voiced: voiced as f64 / loud.max(1) as f64,
        one: one as f64 / frames.max(1) as f64,
        movement: median_or(movement, 0.0),
        decay: median_or(decay, 0.0),
    }
}

/// The name of the method for interleaved stereo `audio`.
pub fn hear(audio: &[f32]) -> &'static str {
    let f = features(audio);
    if f.hits > 0.1 && f.one < 0.5 {
        "drums"
    } else if f.voiced >= 0.4 && f.one >= 0.7 && f.movement >= 10.0 && f.decay > -9.0 {
        // A held, moving single pitch: a voice. A plucked or struck line keeps
        // still and dies away, and sounds better with the chord method.
        "voice"
    } else {
        "chords"
    }
}
