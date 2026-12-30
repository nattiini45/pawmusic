//! Mains hum whose pitch wanders. The hum's fundamental is found and followed
//! from all its overtones together, each overtone's level and phase are measured
//! against that running pitch (synchronous detection, as in a lock-in
//! amplifier; R. H. Dicke, "The measurement of thermal radiation at microwave
//! frequencies", Rev. Sci. Instrum. 17, 1946), and the measured tone is
//! subtracted. Nothing is filtered, so there is no ringing and no phase change.
//! Short notes near an overtone are kept: hum holds its level, notes don't, so a
//! median over time and a cap at the usual level ignore them.

use super::{Audio, Mark, Params, Repair, Report, RATE};
use crate::json::{n, Value};
use crate::math::{atan2_turns, cos, log10, sin, PI};
use crate::tool::Control;
use crate::tools::multiband::crossover::fft::Fft;

pub const CONTROLS: &[Control] = &[
    Control::choice("base", "Mains", &["auto", "50", "60"], 0, "The mains frequency; auto finds 50 or 60 Hz."),
    Control::switch("follow", "Follow drift", true, "Follow the hum when its pitch wanders."),
    Control::linear("harmonics", "Overtones", "", 1.0, 40.0, 20.0, 1.0, "How many multiples of the mains frequency to remove."),
    Control::linear("amount", "Amount", "", 0.0, 1.0, 1.0, 0.01, "How much of the measured hum to take away."),
    Control::linear("width_hz", "Width", "Hz", 0.1, 4.0, 0.5, 0.05, "How fast the hum's level may change. Narrow keeps more of the music."),
    Control::linear("tilt_db", "Tilt", "dB/oct", -12.0, 0.0, 0.0, 0.5, "Take less from higher overtones."),
];

pub const REPAIR: Repair = Repair {
    kind: "hum",
    label: "Mains hum",
    help: "Follows the hum and its overtones and takes them away without ringing.",
    controls: CONTROLS,
    lists: &[],
    reference: false,
    find,
    run,
};

const DOWN: usize = 8;
const LOW: f64 = RATE / DOWN as f64;
const FRAME: usize = 1 << 14;
const PAD: usize = 1 << 17;
/// Samples summed into one value of a detected overtone: its nulls fall on every
/// other multiple of 1 kHz.
const STEP: usize = 48;

fn low(x: &[f32]) -> Vec<f32> {
    x.chunks(DOWN).map(|c| c.iter().sum::<f32>() / DOWN as f32).collect()
}

/// Power spectra of overlapping frames of the low part, for 0 to 1.6 kHz.
fn spectra(x: &[f32]) -> Vec<Vec<f32>> {
    let fft = Fft::new(PAD);
    let top = (1600.0 / LOW * PAD as f64) as usize;
    let hop = FRAME / 4;
    let count = if x.len() <= FRAME { 1 } else { (x.len() - FRAME).div_ceil(hop) + 1 };
    (0..count)
        .map(|f| {
            let at = (f * hop).min(x.len().saturating_sub(FRAME));
            let len = FRAME.min(x.len() - at);
            let (mut re, mut im) = (vec![0.0f32; PAD], vec![0.0f32; PAD]);
            for i in 0..len {
                let w = 0.5 - 0.5 * cos(2.0 * PI * i as f64 / len as f64) as f32 as f64;
                re[i] = x[at + i] * w as f32;
            }
            fft.run(&mut re, &mut im);
            (0..top).map(|k| re[k] * re[k] + im[k] * im[k]).collect()
        })
        .collect()
}

fn bin(hz: f64) -> f64 {
    hz / LOW * PAD as f64
}

/// The strongest bin within `reach` Hz of `hz`, its place refined by a parabola.
fn peak(power: &[f32], hz: f64, reach: f64) -> (f64, f64) {
    let lo = (bin(hz - reach) as usize).max(1);
    let hi = (bin(hz + reach) as usize + 1).min(power.len() - 2);
    if lo >= hi {
        return (hz, 0.0);
    }
    let at = (lo..hi).max_by(|&a, &b| power[a].total_cmp(&power[b])).unwrap_or(lo);
    let db = |i: usize| 10.0 * log10(power[i] as f64 + 1e-20);
    let (a, b, c) = (db(at - 1), db(at), db(at + 1));
    let shift = if (a - 2.0 * b + c).abs() > 1e-9 { (0.5 * (a - c) / (a - 2.0 * b + c)).clamp(-0.5, 0.5) } else { 0.0 };
    ((at as f64 + shift) * LOW / PAD as f64, power[at] as f64)
}

/// The usual power around `hz`, away from the peak itself.
fn floor_near(power: &[f32], hz: f64) -> f64 {
    let mut v = Vec::new();
    for k in (bin(hz - 9.0).max(1.0) as usize)..(bin(hz + 9.0) as usize).min(power.len()) {
        if (k as f64 - bin(hz)).abs() > bin(2.0) {
            v.push(power[k]);
        }
    }
    v.sort_by(|a, b| a.total_cmp(b));
    v.get(v.len() / 2).map_or(0.0, |&x| x as f64)
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.total_cmp(b));
    v.get(v.len() / 2).copied().unwrap_or(0.0)
}

struct Hum {
    /// Fundamental of every frame.
    track: Vec<f64>,
    base: f64,
    /// Overtones that stand out all the way through, with their strength in dB.
    present: Vec<(usize, f64)>,
}

/// Look for hum around one mains frequency: how strongly it stands out.
fn around(frames: &[Vec<f32>], base: f64, harmonics: usize, told: bool) -> (f64, Hum) {
    // A mains frequency the person named is trusted further.
    let (need, always) = if told { (11.0, 6.0) } else { (14.0, 10.0) };
    let reach = |k: usize| (0.012 * base * k as f64).min(4.0);
    // Pick the fundamental whose overtones stand out most in most frames.
    let score = |f0: f64| -> (f64, Vec<(usize, f64)>) {
        let mut total = 0.0;
        let mut present = Vec::new();
        for k in 1..=harmonics {
            let hz = f0 * k as f64;
            if hz > 1550.0 {
                break;
            }
            let out: Vec<f64> = frames
                .iter()
                .map(|p| {
                    let (_, power) = peak(p, hz, 0.25 + 0.002 * hz);
                    10.0 * log10((power + 1e-20) / (floor_near(p, hz) + 1e-20))
                })
                .collect();
            let mut sorted = out.clone();
            sorted.sort_by(|a, b| a.total_cmp(b));
            let (quarter, usual) = (sorted[sorted.len() / 4], median(out));
            // Hum is there the whole time, not only while a note sounds.
            if usual > need && quarter > always {
                present.push((k, usual));
                total += (usual - need).min(30.0);
            }
        }
        (total, present)
    };
    let mut best = (0.0, base, Vec::new());
    let mut f0 = base - 0.8;
    while f0 <= base + 0.8 {
        let (total, present) = score(f0);
        if total > best.0 {
            best = (total, f0, present);
        }
        f0 += 0.1;
    }
    let (total, centre, present) = best;
    // Follow it frame by frame from the overtones that are there.
    let mut track: Vec<f64> = frames
        .iter()
        .map(|p| {
            let (mut sum, mut weight) = (0.0, 0.0);
            for &(k, strength) in &present {
                let (hz, _) = peak(p, centre * k as f64, reach(k));
                let w = (strength - 12.0) * (k * k).min(64) as f64;
                sum += w * hz / k as f64;
                weight += w;
            }
            if weight > 0.0 { sum / weight } else { centre }
        })
        .collect();
    let raw = track.clone();
    for i in 0..track.len() {
        track[i] = median(raw[i.saturating_sub(1)..(i + 2).min(raw.len())].to_vec());
    }
    (total, Hum { track, base, present })
}

fn detect(x: &[f32], p: &Params) -> Option<Hum> {
    let frames = spectra(&low(x));
    let harmonics = p.num("harmonics") as usize;
    let bases: &[f64] = match p.choice("base") {
        "50" => &[50.0],
        "60" => &[60.0],
        _ => &[50.0, 60.0],
    };
    let mut best: Option<(f64, Hum)> = None;
    for &base in bases {
        let found = around(&frames, base, harmonics, p.choice("base") != "auto");
        if found.0 > 0.0 && best.as_ref().is_none_or(|b| found.0 > b.0) {
            best = Some(found);
        }
    }
    let (_, mut hum) = best?;
    steady(x, &mut hum);
    if p.choice("base") == "auto" && !hum.present.is_empty() {
        // A played note can hold still too. Mains sit very close to their
        // frequency and show the fundamental or a family of low overtones.
        let has = |k: usize| hum.present.iter().any(|p| p.0 == k);
        let loud = hum.present.iter().any(|p| p.1 > 40.0);
        let family = hum.present.len() >= 3 && (has(2) || has(3));
        if (median(hum.track.clone()) - hum.base).abs() > 0.3 || !(has(1) || family || loud) {
            return None;
        }
    }
    (!hum.present.is_empty()).then_some(hum)
}

/// Keep the overtones whose level and phase hold still once the pitch is followed.
/// A note that happens to sit on an overtone swells, fades or wavers.
fn steady(x: &[f32], hum: &mut Hum) {
    let mut f0: Vec<f64> = (0..x.len()).map(|i| at(&hum.track, i)).collect();
    refine(x, &mut f0, &hum.present);
    let k: Vec<usize> = hum.present.iter().map(|p| p.0).collect();
    let window = (1.5 * RATE) as usize / STEP;
    let rows = mixed(x, &phase(&f0), &k, 0.0);
    let kept: Vec<(usize, f64, bool)> = rows
        .iter()
        .zip(&hum.present)
        .filter_map(|(row, &(h, strength))| {
            let looks = smoothed(row, window, window / 2);
            let mut sizes: Vec<f64> = looks.iter().map(|v| crate::math::sqrt(v.0 * v.0 + v.1 * v.1)).collect();
            let turns: Vec<f64> = looks
                .windows(2)
                .map(|w| {
                    let (a, b) = (w[0], w[1]);
                    let norm = crate::math::sqrt((a.0 * a.0 + a.1 * a.1) * (b.0 * b.0 + b.1 * b.1)).max(1e-20);
                    (a.0 * b.0 + a.1 * b.1) / norm
                })
                .collect();
            sizes.sort_by(|a, b| a.total_cmp(b));
            let level = sizes[sizes.len() / 2];
            let low = sizes[sizes.len() / 5] / level.max(1e-20);
            let still = if turns.is_empty() { 1.0 } else { median(turns) };
            (low > 0.55 && still > 0.9 && level > 1e-5).then_some((h, strength, low > 0.75 && still > 0.98))
        })
        .collect();
    // One lone overtone has to be very steady to count.
    let alone = kept.len() < 2;
    hum.present = kept.into_iter().filter(|k| !alone || k.2).map(|k| (k.0, k.1)).collect();
}

/// The fundamental at a sample, between the frame centres.
fn at(track: &[f64], sample: usize) -> f64 {
    let hop = (FRAME / 4 * DOWN) as f64;
    let pos = ((sample as f64 - (FRAME * DOWN / 2) as f64) / hop).clamp(0.0, (track.len() - 1) as f64);
    let i = (pos as usize).min(track.len().saturating_sub(2));
    if track.len() < 2 {
        return track[0];
    }
    track[i] + (track[i + 1] - track[i]) * (pos - i as f64).min(1.0)
}

/// The running phase of the fundamental, in turns, at every sample.
fn phase(f0: &[f64]) -> Vec<f64> {
    let mut turns = 0.0;
    f0.iter()
        .map(|&f| {
            let now = turns;
            turns += f / RATE;
            turns -= crate::math::floor(turns);
            now
        })
        .collect()
}

/// `x * exp(-j k phase)` summed over each `STEP` samples, for k from 1 to `harmonics`,
/// and for two frequencies 1.7 Hz to each side of every one as a measure of what else is there.
fn mixed(x: &[f32], turns: &[f64], k: &[usize], offset_hz: f64) -> Vec<Vec<(f64, f64)>> {
    let steps = x.len().div_ceil(STEP);
    let mut out = vec![vec![(0.0, 0.0); steps]; k.len()];
    let top = k.iter().copied().max().unwrap_or(0);
    let mut powers = vec![(0.0, 0.0); top + 1];
    for (i, &v) in x.iter().enumerate() {
        let angle = 2.0 * PI * turns[i];
        let one = (cos(angle), -sin(angle));
        let extra = 2.0 * PI * offset_hz * i as f64 / RATE;
        let mut now = if offset_hz == 0.0 { (1.0, 0.0) } else { (cos(extra), -sin(extra)) };
        for slot in powers.iter_mut() {
            *slot = now;
            now = (now.0 * one.0 - now.1 * one.1, now.0 * one.1 + now.1 * one.0);
        }
        for (row, &h) in out.iter_mut().zip(k) {
            let cell = &mut row[i / STEP];
            cell.0 += v as f64 * powers[h].0;
            cell.1 += v as f64 * powers[h].1;
        }
    }
    out
}

/// Hann weighted averages of a mixed signal, `hop` steps apart.
fn smoothed(row: &[(f64, f64)], window: usize, hop: usize) -> Vec<(f64, f64)> {
    let count = row.len().div_ceil(hop) + 1;
    let half = window / 2;
    let shape: Vec<f64> = (0..window).map(|i| 0.5 - 0.5 * cos(2.0 * PI * (i as f64 + 0.5) / window as f64)).collect();
    (0..count)
        .map(|c| {
            // At the ends the window stays inside the recording.
            let centre = (c * hop).clamp(half, row.len().saturating_sub(half).max(half));
            let start = centre - half;
            let (mut re, mut im, mut w) = (0.0, 0.0, 0.0);
            for i in 0..window {
                if let Some(v) = row.get(start + i) {
                    re += shape[i] * v.0;
                    im += shape[i] * v.1;
                    w += shape[i] * STEP as f64;
                }
            }
            if w > 0.0 { (2.0 * re / w, 2.0 * im / w) } else { (0.0, 0.0) }
        })
        .collect()
}

/// Sharpen the pitch track: a steady overtone's phase must stand still, so any
/// turning left over, averaged over all overtones, is the error of the pitch.
fn refine(x: &[f32], f0: &mut [f64], present: &[(usize, f64)]) {
    let k: Vec<usize> = present.iter().map(|p| p.0).collect();
    let window = (1.5 * RATE) as usize / STEP;
    let hop = window / 6;
    for _ in 0..2 {
        let rows = mixed(x, &phase(f0), &k, 0.0);
        let looks: Vec<Vec<(f64, f64)>> = rows.iter().map(|r| smoothed(r, window, hop)).collect();
        let count = looks[0].len();
        let seconds = (hop * STEP) as f64 / RATE;
        let mut error = vec![0.0; count];
        for (c, e) in error.iter_mut().enumerate().take(count.saturating_sub(1)) {
            let (mut sum, mut weight) = (0.0, 0.0);
            for (row, &(h, _)) in looks.iter().zip(present) {
                let (a, b) = (row[c], row[c + 1]);
                let turn = atan2_turns(a.0 * b.1 - a.1 * b.0, a.0 * b.0 + a.1 * b.1);
                let w = (a.0 * a.0 + a.1 * a.1) * (h * h) as f64;
                sum += w * turn / seconds / h as f64;
                weight += w;
            }
            *e = if weight > 1e-20 { (sum / weight).clamp(-0.3, 0.3) } else { 0.0 };
        }
        if count > 1 {
            error[count - 1] = error[count - 2];
        }
        let steady: Vec<f64> = (0..count).map(|c| median(error[c.saturating_sub(3)..(c + 4).min(count)].to_vec())).collect();
        for (i, f) in f0.iter_mut().enumerate() {
            // The value `c` sits half way between the windows `c` and `c + 1`.
            let pos = (i as f64 / (hop * STEP) as f64 - 0.5).clamp(0.0, (count - 1) as f64);
            let c = (pos as usize).min(count - 1);
            let next = (c + 1).min(count - 1);
            *f += steady[c] + (steady[next] - steady[c]) * (pos - c as f64);
        }
    }
}

fn channel(x: &mut [f32], p: &Params, hum: &Hum) -> Vec<(usize, f64)> {
    let len = x.len();
    let mut f0: Vec<f64> = if p.on("follow") {
        (0..len).map(|i| at(&hum.track, i)).collect()
    } else {
        vec![median(hum.track.clone()); len]
    };
    if p.on("follow") {
        refine(x, &mut f0, &hum.present);
    }
    let turns = phase(&f0);
    let pitch = median(hum.track.clone());
    let top = p.num("harmonics") as usize;
    let k: Vec<usize> = (1..=top).filter(|&k| (pitch * k as f64) < 12000.0).collect();
    let width = p.num("width_hz");
    let window = ((1.0 / width).clamp(0.25, 6.0) * RATE) as usize / STEP;
    let hop = (window / 4).max(1);
    let rows = mixed(x, &turns, &k, 0.0);
    let beside = [mixed(x, &turns, &k, 2.3 / width.max(0.5)), mixed(x, &turns, &k, -2.3 / width.max(0.5))];
    let mut used = Vec::new();
    let mut take: Vec<(usize, Vec<(f64, f64)>)> = Vec::new();
    let size = |v: &(f64, f64)| crate::math::sqrt(v.0 * v.0 + v.1 * v.1);
    for (j, &h) in k.iter().enumerate() {
        let looks = smoothed(&rows[j], window, hop);
        let usual = median(looks.iter().map(size).collect());
        let mut others = Vec::new();
        for side in &beside {
            others.extend(smoothed(&side[j], window, hop).iter().map(size));
        }
        let around = median(others);
        // An overtone is hum only if it stands clearly above its neighbourhood.
        if usual < 2.5 * around || usual < 1e-5 {
            continue;
        }
        let tilt = crate::math::db_to_lin(p.num("tilt_db") * crate::math::log2_fast(h as f64)) * p.num("amount");
        let held: Vec<(f64, f64)> = (0..looks.len())
            .map(|c| {
                let near = &looks[c.saturating_sub(4)..(c + 5).min(looks.len())];
                let re = median(near.iter().map(|v| v.0).collect());
                let im = median(near.iter().map(|v| v.1).collect());
                let cap = (1.3 * usual / size(&(re, im)).max(1e-20)).min(1.0);
                (re * cap * tilt, im * cap * tilt)
            })
            .collect();
        used.push((h, 20.0 * log10(usual)));
        take.push((h, held));
    }
    let stride = (hop * STEP) as f64;
    for i in 0..len {
        let pos = i as f64 / stride;
        let c = pos as usize;
        let t = pos - c as f64;
        let angle = 2.0 * PI * turns[i];
        let one = (cos(angle), sin(angle));
        let mut now = (1.0, 0.0);
        let mut at_k = 0;
        let mut sum = 0.0;
        for (h, held) in &take {
            while at_k < *h {
                now = (now.0 * one.0 - now.1 * one.1, now.0 * one.1 + now.1 * one.0);
                at_k += 1;
            }
            let a = held[c.min(held.len() - 1)];
            let b = held[(c + 1).min(held.len() - 1)];
            let (re, im) = (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t);
            sum += re * now.0 - im * now.1;
        }
        x[i] = (x[i] as f64 - sum) as f32;
    }
    used
}

fn report(hum: &Hum, frames: usize, used: Option<&[(usize, f64)]>) -> Report {
    let low = hum.track.iter().copied().fold(f64::MAX, f64::min);
    let high = hum.track.iter().copied().fold(0.0, f64::max);
    let mut info = vec![
        ("base_hz", n(hum.base)),
        ("found_hz", n((median(hum.track.clone()) * 1000.0).round() / 1000.0)),
        ("drift_hz", n(((high - low) * 1000.0).round() / 1000.0)),
        ("overtones", Value::Arr(hum.present.iter().map(|p| n(p.0 as f64)).collect())),
    ];
    if let Some(used) = used {
        info.push(("removed", Value::Arr(used.iter().map(|u| n(u.0 as f64)).collect())));
    }
    let strength = hum.present.iter().map(|p| p.1).fold(0.0, f64::max);
    Report { marks: vec![Mark { a: 0, b: frames, strength, channels: 3 }], info }
}

fn both(audio: &Audio) -> Vec<f32> {
    audio.ch[0].iter().zip(&audio.ch[1]).map(|(a, b)| 0.5 * (a + b)).collect()
}

fn find(audio: &Audio, p: &Params) -> Result<Report, String> {
    if audio.frames() < RATE as usize {
        return Ok(Report::default());
    }
    Ok(detect(&both(audio), p).map_or_else(Report::default, |h| report(&h, audio.frames(), None)))
}

fn run(audio: &mut Audio, p: &Params) -> Result<Report, String> {
    if audio.frames() < RATE as usize {
        return Err("Hum needs at least a second of recording to be measured.".into());
    }
    // Without hum that stands out, nothing is changed.
    let Some(hum) = detect(&both(audio), p) else { return Ok(Report::default()) };
    let mut used = Vec::new();
    for c in 0..audio.work() {
        let mine = channel(&mut audio.ch[c], p, &hum);
        if c == 0 {
            used = mine;
        }
    }
    Ok(report(&hum, audio.frames(), Some(&used)))
}
