//! Reads a signal at any position between its samples: a sinc windowed with a
//! Kaiser window (J. F. Kaiser, 1974), 64 samples wide, cut off below the
//! lower of the two rates.

use super::{Pair, Reading, Span};
use crate::math::{sin, sqrt, PI};

pub const REACH: usize = 32;
const PHASES: usize = 512;
const BETA: f64 = 10.0;
/// Below the fold frequency, leaving room for the window's skirt.
const EDGE: f64 = 0.97;

fn bessel0(x: f64) -> f64 {
    let (mut term, mut sum) = (1.0, 1.0);
    for k in 1..32 {
        term *= (x / (2.0 * k as f64)) * (x / (2.0 * k as f64));
        sum += term;
        if term < 1e-12 * sum {
            break;
        }
    }
    sum
}

/// (PHASES + 1) rows of 2 * REACH taps.
fn table(cutoff: f64) -> Vec<f32> {
    let mut out = Vec::with_capacity((PHASES + 1) * 2 * REACH);
    let whole = bessel0(BETA);
    for p in 0..=PHASES {
        let part = p as f64 / PHASES as f64;
        for k in 0..2 * REACH {
            let t = k as f64 - (REACH as f64 - 1.0) - part;
            let x = PI * cutoff * t;
            let sinc = if t.abs() < 1e-12 { 1.0 } else { sin(x) / x };
            let r = t / REACH as f64;
            let window = if r.abs() >= 1.0 { 0.0 } else { bessel0(BETA * sqrt(1.0 - r * r)) / whole };
            out.push((cutoff * sinc * window) as f32);
        }
    }
    out
}

/// Output samples `from..to` read from `x` at the positions `reading` gives.
pub fn read(x: &Span, reading: &Reading, from: usize, to: usize) -> Pair {
    let mut out = [vec![0.0f32; to - from], vec![0.0f32; to - from]];
    // One table per cutoff; a drawn pitch line moves it in steps of 1 %.
    let mut tables: Vec<(u32, Vec<f32>)> = Vec::new();
    for t in from..to {
        let position = reading.position(t as f64);
        let step = (reading.position(t as f64 + 1.0) - position).max(1e-3);
        let key = crate::math::floor((1.0 / step).min(1.0) * 100.0 + 1e-6) as u32;
        let index = match tables.iter().position(|(k, _)| *k == key) {
            Some(i) => i,
            None => {
                tables.push((key, table(EDGE * key as f64 / 100.0)));
                tables.len() - 1
            }
        };
        let taps = &tables[index].1;
        let whole = crate::math::floor(position);
        let phase = (position - whole) * PHASES as f64;
        let row = (phase as usize).min(PHASES - 1);
        let mix = (phase - row as f64) as f32;
        let first = whole as i64 - (REACH as i64 - 1);
        let (mut l, mut r) = (0.0f32, 0.0f32);
        for k in 0..2 * REACH {
            let w = taps[row * 2 * REACH + k] * (1.0 - mix) + taps[(row + 1) * 2 * REACH + k] * mix;
            let (a, b) = x.get(first + k as i64);
            l += w * a;
            r += w * b;
        }
        out[0][t - from] = l;
        out[1][t - from] = r;
    }
    out
}
