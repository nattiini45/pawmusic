//! The spreading stage of `paw:reverb` version 2: four steps of eight delays,
//! each followed by a Hadamard mix, so one hit becomes thousands of echoes
//! before the tail begins (the multichannel diffusion of Jot and others, after
//! Schroeder 1962). Every step is orthogonal, so nothing is coloured or lost.
//!
//! Each step keeps one ring with its eight delays side by side, which keeps a
//! sample's reads and writes close together.

use super::{next, prime_from};
use crate::tool::RATE;

pub const WAYS: usize = 8;
pub const STEPS: usize = 4;
/// 1 / sqrt(8).
const SHARE: f64 = 0.353_553_390_593_273_8;

struct Step {
    ring: Vec<f32>,
    delay: [usize; WAYS],
    flip: [f32; WAYS],
    mask: usize,
}

pub struct Spread {
    steps: [Step; STEPS],
    at: usize,
}

impl Spread {
    /// `ranges_ms` is how far apart the delays of each step lie; `seed` picks
    /// them, so two sides or two spaces never share a pattern.
    pub fn new(ranges_ms: [f64; STEPS], seed: u32) -> Spread {
        let mut z = 0x2545_F491u32 ^ seed;
        // All the delays are drawn first, then all the signs.
        let delays: [[usize; WAYS]; STEPS] = core::array::from_fn(|s| {
            core::array::from_fn(|i| {
                let ms = ranges_ms[s] * (i as f64 + next(&mut z)) / WAYS as f64;
                prime_from((ms * RATE * 1e-3) as usize + 3)
            })
        });
        let steps = delays.map(|delay| {
            let flip = core::array::from_fn(|_| if next(&mut z) < 0.5 { -1.0 } else { 1.0 });
            let size = (delay.iter().max().copied().unwrap_or(0) + 1).next_power_of_two();
            Step { ring: vec![0.0; size * WAYS], delay, flip, mask: size - 1 }
        });
        Spread { steps, at: 0 }
    }

    pub fn reset(&mut self) {
        for s in &mut self.steps {
            s.ring.fill(0.0);
        }
        self.at = 0;
    }

    /// One sample in, eight out, together as loud as the one.
    #[inline]
    pub fn tick(&mut self, x: f64) -> [f64; WAYS] {
        let mut v = [(x * SHARE) as f32; WAYS];
        for s in &mut self.steps {
            let here = (self.at & s.mask) * WAYS;
            s.ring[here..here + WAYS].copy_from_slice(&v);
            for i in 0..WAYS {
                v[i] = s.ring[(self.at.wrapping_sub(s.delay[i]) & s.mask) * WAYS + i] * s.flip[i];
            }
            // Hadamard: neighbours four apart, then two, then one.
            let a: [f32; WAYS] = core::array::from_fn(|i| if i < 4 { v[i] + v[i + 4] } else { v[i - 4] - v[i] });
            let b: [f32; WAYS] = core::array::from_fn(|i| if i % 4 < 2 { a[i] + a[i + 2] } else { a[i - 2] - a[i] });
            v = core::array::from_fn(|i| (if i % 2 == 0 { b[i] + b[i + 1] } else { b[i - 1] - b[i] }) * SHARE as f32);
        }
        self.at = self.at.wrapping_add(1);
        v.map(|u| if u.abs() < 1e-18 { 0.0 } else { u as f64 })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_click_becomes_dense_within_its_span_and_loses_nothing() {
        let ranges = [2.5, 5.0, 10.0, 18.0];
        let span = (ranges.iter().sum::<f64>() * RATE * 1e-3) as usize + 100;
        let mut spread = Spread::new(ranges, 3);
        let out: Vec<[f64; WAYS]> = (0..span + 4800).map(|i| spread.tick(if i == 0 { 1.0 } else { 0.0 })).collect();
        let energy = |part: &[[f64; WAYS]]| part.iter().flatten().map(|v| v * v).sum::<f64>();
        assert!((energy(&out) - 1.0).abs() < 1e-4, "{}", energy(&out));
        assert!(energy(&out[span..]) == 0.0, "something came after the longest way");
        // A third of the way in, echoes crowd every place they can reach: four
        // odd lengths add to an even one, so that is every second sample.
        let sounding = out[span / 3..span / 2].iter().filter(|s| s[0].abs() > 1e-6).count();
        let places = (span / 2 - span / 3) / 2;
        assert!(sounding * 3 > places * 2, "{sounding} of {places}");
    }
}
