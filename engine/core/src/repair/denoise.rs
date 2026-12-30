//! Steady noise under music and voices. The noise's spectrum is taken from a
//! stretch the person points at, or from the quietest moments of each frequency
//! (R. Martin, "Noise power spectral density estimation based on optimal
//! smoothing and minimum statistics", IEEE Trans. Speech Audio Process. 9(5),
//! 2001, in its simple percentile form), and each moment of each frequency is
//! turned down by the minimum mean square error estimate of its log amplitude
//! (Y. Ephraim and D. Malah, IEEE Trans. ASSP 32(6), 1984 and 33(2), 1985).
//! Because the whole recording is there, the estimate looks both ahead and back,
//! so attacks and tails are kept.

use super::spectrum::Stft;
use super::{Audio, Mark, Params, Repair, Report, RATE};
use crate::json::{n, Value};
use crate::math::{db_to_lin, lin_to_db, sqrt};
use crate::tool::Control;

pub const CONTROLS: &[Control] = &[
    Control::linear("reduction_db", "Clean", "dB", 0.0, 40.0, 18.0, 0.5, "How far the noise is turned down."),
    Control::linear("sensitivity_db", "Profile", "dB", -12.0, 12.0, 0.0, 0.5, "Treat the noise as this much louder or quieter than it was measured."),
    Control::choice("profile", "Noise", &["fixed", "follow"], 0, "One noise picture for the whole recording, or one that follows noise that changes."),
    Control::linear("speed_s", "Speed", "s", 0.5, 10.0, 2.0, 0.1, "How fast a following noise picture changes."),
    Control::linear("smoothing", "Smoothing", "", 0.0, 1.0, 0.8, 0.01, "Higher leaves less watery residue, lower keeps quick detail."),
    Control::switch("keep_attacks", "Keep attacks", true, "Let the start of a note through as played."),
    Control::switch("voice", "Voice", false, "Shorter moments, for speech and singing."),
    Control::linear("low_db", "Lows", "dB", -24.0, 24.0, 0.0, 0.5, "More or less cleaning below 250 Hz."),
    Control::linear("mid_db", "Mids", "dB", -24.0, 24.0, 0.0, 0.5, "More or less cleaning from 250 Hz to 4 kHz."),
    Control::linear("high_db", "Highs", "dB", -24.0, 24.0, 0.0, 0.5, "More or less cleaning above 4 kHz."),
];

pub const REPAIR: Repair = Repair {
    kind: "denoise",
    label: "Noise clean-up",
    help: "Turns steady noise down under the music without cutting it off.",
    controls: CONTROLS,
    lists: &["learn"],
    reference: false,
    find,
    run,
};

const BIAS: f32 = 3.0;

/// The exponential integral E1, for x above zero.
fn e1(x: f32) -> f32 {
    if x < 1.0 {
        let (mut term, mut sum) = (1.0f32, 0.0f32);
        for k in 1..12 {
            term *= -x / k as f32;
            sum -= term / k as f32;
        }
        -0.577_215_7 - libm::logf(x) + sum
    } else {
        // Continued fraction, evaluated from the inside.
        let mut tail = 0.0f32;
        for k in (1..=12).rev() {
            tail = k as f32 / (1.0 + k as f32 / (x + tail));
        }
        libm::expf(-x) / (x + tail)
    }
}

/// The gain that estimates the log amplitude of the clean sound best, from the
/// signal to noise ratio before (`prior`) and after (`post`) hearing this moment.
fn gain(prior: f32, post: f32) -> f32 {
    let w = prior / (1.0 + prior);
    let v = (w * post).clamp(1e-5, 60.0);
    (w * libm::expf(0.5 * e1(v))).min(1.0)
}

struct Grid {
    frames: usize,
    bins: usize,
    /// Power of both channels together, one frame after the other.
    power: Vec<f32>,
}

fn grid(stft: &Stft, audio: &Audio) -> Grid {
    let (frames, bins) = (stft.frames(audio.frames()), stft.bins());
    let mut power = vec![0.0f32; frames * bins];
    let (mut re, mut im) = (vec![0.0; stft.size], vec![0.0; stft.size]);
    for c in 0..audio.work() {
        for k in 0..frames {
            stft.analyze(&audio.ch[c], k, &mut re, &mut im);
            for b in 0..bins {
                power[k * bins + b] += (re[b] * re[b] + im[b] * im[b]) / audio.work() as f32;
            }
        }
    }
    Grid { frames, bins, power }
}

/// A low point of each neighbourhood of bins: noise is broad, a played tone is
/// narrow and stands above it, so the tone isn't taken for noise.
fn smooth_across(v: &[f32], at: f32) -> Vec<f32> {
    let mut near = Vec::new();
    let low: Vec<f32> = (0..v.len())
        .map(|i| {
            let reach = 6 + i / 8;
            near.clear();
            near.extend_from_slice(&v[i.saturating_sub(reach)..(i + reach + 1).min(v.len())]);
            near.sort_by(|a: &f32, b| a.total_cmp(b));
            near[(near.len() as f32 * at) as usize]
        })
        .collect();
    (0..low.len())
        .map(|i| {
            let part = &low[i.saturating_sub(3)..(i + 4).min(low.len())];
            part.iter().sum::<f32>() / part.len() as f32
        })
        .collect()
}

/// The quantile of each bin's power over some frames, made into a mean for
/// noise, whose power has an exponential spread.
fn quietest(grid: &Grid, from: usize, to: usize) -> Vec<f32> {
    let at = 0.1;
    // The tenth of three averaged frames lies this far below the mean of noise,
    // and the low point across bins a little further (measured on white noise).
    let bias = BIAS;
    let mut out = vec![0.0; grid.bins];
    let mut v = Vec::with_capacity(to - from);
    for (b, o) in out.iter_mut().enumerate() {
        v.clear();
        for k in from..to {
            let p = |k: usize| grid.power[k * grid.bins + b];
            v.push((p(k.saturating_sub(1).max(from)) + p(k) + p((k + 1).min(to - 1))) / 3.0);
        }
        // Digital silence between takes says nothing about the noise.
        v.retain(|&x| x > 1e-12);
        if v.is_empty() {
            continue;
        }
        v.sort_by(|a, b| a.total_cmp(b));
        *o = v[(v.len() as f32 * at) as usize] * bias;
    }
    smooth_across(&out, 0.3)
}

/// The noise power of every bin at every frame: one row when it stays the same.
fn profile(stft: &Stft, grid: &Grid, p: &Params) -> Result<Vec<Vec<f32>>, String> {
    let learn = p.get("learn").arr();
    let inner = |from_s: f64, to_s: f64| {
        let k = |s: f64| (((s * RATE) as usize + (stft.size - stft.hop)) / stft.hop).min(grid.frames);
        // Only frames that lie wholly inside the stretch.
        let a = k(from_s) + 1;
        let b = k(to_s).saturating_sub(stft.size / stft.hop);
        (a, b)
    };
    let scale = db_to_lin(2.0 * p.num("sensitivity_db")) as f32;
    let mut rows = if !learn.is_empty() {
        let (Some(from), Some(to)) = (learn.first().and_then(Value::num), learn.get(1).and_then(Value::num)) else {
            return Err("'learn' is [from, to] in seconds: a stretch with only noise.".into());
        };
        if !(from >= 0.0 && to > from) {
            return Err("'learn' is [from, to] in seconds: a stretch with only noise.".into());
        }
        let (a, b) = inner(from, to);
        if b < a + 4 {
            return Err("The stretch to learn from must be at least a quarter of a second inside the recording.".into());
        }
        let mean: Vec<f32> = (0..grid.bins).map(|i| (a..b).map(|k| grid.power[k * grid.bins + i]).sum::<f32>() / (b - a) as f32).collect();
        // A measured stretch is its own answer; only tidy it.
        vec![(0..grid.bins).map(|i| {
            let part = &mean[i.saturating_sub(2)..(i + 3).min(grid.bins)];
            part.iter().sum::<f32>() / part.len() as f32
        }).collect()]
    } else if p.choice("profile") == "follow" {
        let span = ((p.num("speed_s") * RATE) as usize / stft.hop).max(8);
        let step = (span / 4).max(1);
        (0..grid.frames.div_ceil(step))
            .map(|i| {
                let mid = i * step;
                let from = mid.saturating_sub(span / 2).min(grid.frames.saturating_sub(span.min(grid.frames)));
                quietest(grid, from, (from + span).min(grid.frames))
            })
            .collect()
    } else {
        vec![quietest(grid, 0, grid.frames)]
    };
    for row in &mut rows {
        row.iter_mut().for_each(|v| *v = (*v * scale).max(1e-12));
    }
    Ok(rows)
}

struct Setup {
    size: usize,
    hop: usize,
    hold: f32,
}

fn setup(p: &Params) -> Setup {
    let voice = p.on("voice");
    let size = if voice { 1024 } else { 2048 };
    // Smoothing 0..1 as the memory of the signal to noise estimate, 0.9..0.995.
    Setup { size, hop: size / 4, hold: 0.92 + 0.075 * p.num("smoothing") as f32 }
}

/// How far each bin of each frame may be turned down, as a gain.
fn floors(p: &Params, bins: usize, size: usize) -> Vec<f32> {
    (0..bins)
        .map(|b| {
            let hz = b as f64 * RATE / size as f64;
            let extra = if hz < 250.0 {
                p.num("low_db")
            } else if hz < 4000.0 {
                p.num("mid_db")
            } else {
                p.num("high_db")
            };
            db_to_lin(-(p.num("reduction_db") + extra).max(0.0)) as f32
        })
        .collect()
}

/// The gain of every bin in every frame.
fn gains(grid: &Grid, noise: &[Vec<f32>], step: usize, floor: &[f32], hold: f32, attacks: bool) -> Vec<f32> {
    let (frames, bins) = (grid.frames, grid.bins);
    let row = |k: usize| &noise[(k / step.max(1)).min(noise.len() - 1)];
    let mut out = vec![0.0f32; frames * bins];
    for backwards in [false, true] {
        let mut clean = vec![0.0f32; bins]; // last frame's estimate, as a ratio to the noise
        let mut last = 0.0f32;
        for n in 0..frames {
            let k = if backwards { frames - 1 - n } else { n };
            let noise = row(k);
            let power = &grid.power[k * bins..(k + 1) * bins];
            let total: f32 = power.iter().sum();
            // A sudden rise is an attack: judge it by itself, and turn it down only half as far.
            let attack = attacks && !backwards && last > 0.0 && total > 2.5 * last;
            let hold = if attack { 0.6 } else { hold };
            last = total;
            for b in 0..bins {
                // Neighbouring bins are judged together, so lone specks don't open.
                let near = 0.25 * power[b.saturating_sub(1)] + 0.5 * power[b] + 0.25 * power[(b + 1).min(bins - 1)];
                let post = (near / noise[b]).min(1e4);
                let prior = (hold * clean[b] + (1.0 - hold) * (post - 1.0).max(0.0)).max(floor[b] * floor[b]);
                let g = gain(prior, post.max(1e-3)).max(floor[b]);
                clean[b] = g * g * post;
                let g = if attack { sqrt(g as f64) as f32 } else { g };
                let cell = &mut out[k * bins + b];
                *cell = cell.max(g);
            }
        }
    }
    out
}

fn report(rows: &[Vec<f32>], size: usize, frames: usize) -> Report {
    // The noise level as a loudness: bins back to a mean square.
    let window = size as f64 / 2.0;
    let mean: f64 = rows.iter().map(|r| r.iter().map(|&v| v as f64).sum::<f64>()).sum::<f64>() / rows.len() as f64;
    let rms_db = 0.5 * lin_to_db((2.0 * mean / (size as f64 * window)).max(1e-30));
    Report {
        marks: vec![Mark { a: 0, b: frames, strength: rms_db, channels: 3 }],
        info: vec![("noise_db", n((rms_db * 10.0).round() / 10.0))],
    }
}

fn prepare(audio: &Audio, p: &Params) -> Result<(Stft, Grid, Vec<Vec<f32>>, usize), String> {
    let s = setup(p);
    let stft = Stft::new(s.size, s.hop);
    let grid = grid(&stft, audio);
    let noise = profile(&stft, &grid, p)?;
    let step = if noise.len() > 1 { grid.frames.div_ceil(noise.len()) } else { grid.frames };
    Ok((stft, grid, noise, step))
}

fn find(audio: &Audio, p: &Params) -> Result<Report, String> {
    if audio.frames() < RATE as usize / 2 {
        return Ok(Report::default());
    }
    let (stft, _, noise, _) = prepare(audio, p)?;
    Ok(report(&noise, stft.size, audio.frames()))
}

fn run(audio: &mut Audio, p: &Params) -> Result<Report, String> {
    if audio.frames() < RATE as usize / 2 {
        return Err("Noise clean-up needs at least half a second of recording.".into());
    }
    let (stft, grid, noise, step) = prepare(audio, p)?;
    let s = setup(p);
    let floor = floors(p, grid.bins, stft.size);
    let gains = gains(&grid, &noise, step, &floor, s.hold, p.on("keep_attacks"));
    let (mut re, mut im) = (vec![0.0; stft.size], vec![0.0; stft.size]);
    for c in 0..audio.work() {
        let mut out = vec![0.0f32; audio.frames()];
        for k in 0..grid.frames {
            stft.analyze(&audio.ch[c], k, &mut re, &mut im);
            for b in 0..grid.bins {
                let g = gains[k * grid.bins + b];
                re[b] *= g;
                im[b] *= g;
            }
            stft.add(&mut re, &mut im, k, &mut out);
        }
        audio.ch[c] = out;
    }
    Ok(report(&noise, stft.size, audio.frames()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_quiet_estimate_of_white_noise_is_its_mean() {
        let mut state = 7u32;
        let mut noise = || {
            let mut sum = 0.0;
            for _ in 0..12 {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                sum += (state >> 8) as f32 / (1u32 << 24) as f32;
            }
            (sum - 6.0) * 0.05
        };
        let x: Vec<f32> = (0..2 * 48000 * 8).map(|_| noise()).collect();
        let audio = Audio::from_interleaved(&x);
        let stft = Stft::new(2048, 512);
        let grid = grid(&stft, &audio);
        let ratio = |row: &[f32]| {
            let mean = grid.power.iter().sum::<f32>() / grid.power.len() as f32;
            row.iter().sum::<f32>() / row.len() as f32 / mean
        };
        let row = quietest(&grid, 0, grid.frames);
        assert!((0.8..1.25).contains(&ratio(&row)), "{}", ratio(&row));
        // A plain minimum would sit far below, and the check sees that.
        let low: Vec<f32> = (0..grid.bins).map(|b| (0..grid.frames).map(|k| grid.power[k * grid.bins + b]).fold(f32::MAX, f32::min)).collect();
        assert!(ratio(&low) < 0.5);
    }
}
