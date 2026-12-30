//! Where sounds start: a rise in any of four bands (sub-band energy rise, after
//! J. P. Bello and others, "A tutorial on onset detection in music signals",
//! IEEE Transactions on Speech and Audio Processing 13, 2005), placed on the
//! first sample that leaves the level before it.

use crate::math::{cos, log10, sin, sqrt, PI};

const BLOCK: usize = 64;
/// Blocks in one window of energy: 256 samples.
const WINDOW: usize = 4;
/// A rise of this much in any band is a new sound.
const RISE_DB: f64 = 7.0;
/// Bands quieter than this against their own loudest moment don't count.
const FLOOR_DB: f64 = -50.0;
/// Two onsets are at least this far apart: 30 ms.
const GAP: usize = 1440;

#[derive(Clone, Copy)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
}

impl Biquad {
    /// Second order low or high pass (R. Bristow-Johnson's cookbook, Q 0.707).
    fn pass(hz: f64, high: bool) -> Biquad {
        let w = 2.0 * PI * hz / 48000.0;
        let (c, alpha) = (cos(w), sin(w) / sqrt(2.0));
        let a0 = 1.0 + alpha;
        let k = if high { (1.0 + c) / 2.0 } else { (1.0 - c) / 2.0 };
        let mid = if high { -(1.0 + c) } else { 1.0 - c };
        Biquad { b: [k / a0, mid / a0, k / a0], a: [-2.0 * c / a0, (1.0 - alpha) / a0] }
    }
}

/// Energy of each band in every block of 64 samples, both channels together.
fn band_blocks(left: &[f32], right: &[f32]) -> Vec<[f64; 4]> {
    let low = [Biquad::pass(190.0, false)];
    let mid = [Biquad::pass(190.0, true), Biquad::pass(1500.0, false)];
    let upper = [Biquad::pass(1500.0, true), Biquad::pass(5000.0, false)];
    let top = [Biquad::pass(5000.0, true)];
    let bands: [&[Biquad]; 4] = [&low, &mid, &upper, &top];
    let n = left.len();
    let mut out = vec![[0.0f64; 4]; n.div_ceil(BLOCK)];
    for x in [left, right] {
        for (b, band) in bands.iter().enumerate() {
            let mut state = [[0.0f64; 2]; 2];
            for (i, &v) in x.iter().enumerate() {
                let mut s = v as f64;
                for (f, z) in band.iter().zip(state.iter_mut()) {
                    let y = f.b[0] * s + z[0];
                    z[0] = f.b[1] * s - f.a[0] * y + z[1];
                    z[1] = f.b[2] * s - f.a[1] * y;
                    s = y;
                }
                out[i / BLOCK][b] += s * s;
            }
        }
    }
    out
}

/// The first loud sample of each fast rise above the recent level: what
/// beat lock finds (`Tools/timing.py`, `_onsets`).
fn rises(mono: &[f32]) -> Vec<usize> {
    const HOP: usize = 128;
    let n = mono.len();
    let level: Vec<f64> = mono
        .chunks(HOP)
        .map(|c| 10.0 * log10(c.iter().map(|&v| v as f64 * v as f64).sum::<f64>() / HOP as f64 + 1e-12))
        .collect();
    let ceiling = level.iter().fold(f64::NEG_INFINITY, |a, &b| a.max(b));
    let mut found: Vec<usize> = Vec::new();
    if ceiling < -70.0 {
        return found;
    }
    let (look, gap) = (4, 19);
    let mut last: i64 = -gap;
    for i in 0..level.len() {
        let before = level[i.saturating_sub(look)..i].iter().fold(f64::NEG_INFINITY, |a, &b| a.max(b));
        let floor = if i == 0 { -120.0 } else { before };
        if level[i] < (ceiling - 50.0).max(-60.0) || level[i] - floor < 9.0 || i as i64 - last < gap {
            continue;
        }
        let lo = i.saturating_sub(1) * HOP;
        let hi = n.min((i + 1) * HOP + 480);
        let peak = mono[lo..hi].iter().fold(0.0f32, |a, &b| a.max(b.abs()));
        if peak <= 0.0 {
            continue;
        }
        let first = lo + mono[lo..hi].iter().position(|v| v.abs() >= 0.25 * peak).unwrap_or(0);
        if found.last().is_some_and(|&f| first <= f) {
            continue;
        }
        found.push(first);
        last = i as i64;
    }
    found
}

/// Where a sound starts, including one that cancels out in the channel average.
/// The chord and mix methods anchor on these, as beat lock does.
pub fn transients(left: &[f32], right: &[f32]) -> Vec<usize> {
    let mono: Vec<f32> = left.iter().zip(right).map(|(l, r)| 0.5 * (l + r)).collect();
    let mut found = rises(&mono);
    let level: Vec<f32> = left.iter().zip(right).map(|(&l, &r)| sqrt(0.5 * (l as f64 * l as f64 + r as f64 * r as f64)) as f32).collect();
    let (reach, gap) = (496usize, 2400usize);
    for start in rises(&level) {
        let end = (start + reach).min(mono.len());
        let heard = mono[start..end].iter().fold(0.0f32, |a, &b| a.max(b.abs()));
        let there = level[start..end].iter().fold(0.0f32, |a, &b| a.max(b));
        if heard < 0.25 * there && found.iter().all(|&o| o.abs_diff(start) >= gap) {
            found.push(start);
        }
    }
    found.sort_unstable();
    found
}

/// Sample positions where a sound starts, hats under a kick's tail included: what
/// the drum method anchors on.
pub fn find(left: &[f32], right: &[f32]) -> Vec<usize> {
    let n = left.len();
    let blocks = band_blocks(left, right);
    let count = blocks.len();
    let mut energy = vec![[0.0f64; 4]; count];
    for m in 0..count {
        for k in m.saturating_sub(WINDOW - 1)..=m {
            for b in 0..4 {
                energy[m][b] += blocks[k][b];
            }
        }
    }
    let mut top = [0.0f64; 4];
    let mut total = 0.0f64;
    for e in &energy {
        for b in 0..4 {
            top[b] = top[b].max(e[b]);
        }
        total = total.max(e.iter().sum());
    }
    if total <= 1e-10 {
        return Vec::new();
    }
    let floor = crate::math::pow(10.0, FLOOR_DB / 10.0);
    let mut rise = vec![-99.0f64; count];
    for m in 0..count {
        let mut before = [0.0f64; 4];
        for e in &energy[m.saturating_sub(12)..m.saturating_sub(3)] {
            for b in 0..4 {
                before[b] = before[b].max(e[b]);
            }
        }
        for b in 0..4 {
            // Loud against its own band and against everything.
            if energy[m][b] > top[b] * floor && energy[m][b] > total * 3.2e-6 {
                let r = 10.0 * log10((energy[m][b] + 1e-12) / (before[b] + total * 1e-7));
                rise[m] = rise[m].max(r);
            }
        }
    }
    let level = |i: usize| -> f32 { left[i].abs().max(right[i].abs()) };
    let mut found: Vec<usize> = Vec::new();
    let mut m = 0;
    while m < count {
        if rise[m] < RISE_DB {
            m += 1;
            continue;
        }
        let peak = (m..(m + 6).min(count)).fold(m, |a, k| if rise[k] > rise[a] { k } else { a });
        let lo = (m * BLOCK).saturating_sub(BLOCK);
        let hi = (peak * BLOCK + 5 * BLOCK).min(n);
        let prior = (lo.saturating_sub(240)..lo).map(level).fold(0.0f32, f32::max);
        let here = (lo..hi).map(level).fold(0.0f32, f32::max);
        let threshold = (prior * 1.15).max(0.12 * here);
        let at = (lo..hi).find(|&i| level(i) > threshold).unwrap_or(lo);
        if found.last().is_none_or(|&last| at >= last + GAP) {
            found.push(at);
        }
        m += GAP / BLOCK;
    }
    found
}
