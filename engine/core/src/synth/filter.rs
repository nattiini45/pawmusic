//! Butterworth band-passes for the drum kit's noise and metal, as second-order sections.

use super::RATE;
use crate::math::{atan2, cos, exp, sin, sqrt, tan, PI};

pub(crate) const MOST: usize = 4;

#[derive(Clone, Copy, Default)]
pub(crate) struct Band {
    /// a1 and a2 of each section; the zeros are at 0 Hz and half the rate.
    a: [[f64; 2]; MOST],
    z: [[f64; 2]; MOST],
    sections: usize,
    /// Divides the output to unit strength for unit white noise in.
    pub(crate) norm: f64,
}

impl Band {
    /// A band from `lo` to `hi` Hz of order 2 or 4 (that many sections).
    pub(crate) fn new(order: usize, lo: f64, hi: f64) -> Band {
        let w0 = 4.0 * tan(PI * lo / RATE);
        let w1 = 4.0 * tan(PI * hi.min(0.49 * RATE) / RATE);
        let (bw, wo2) = (w1 - w0, w0 * w1);
        let mut band = Band { sections: order, ..Band::default() };
        let mut at = 0;
        // The prototype's poles in the upper half of the left plane; each gives two band-pass poles.
        for k in 0..order / 2 {
            let angle = PI * (2 * k + order + 1) as f64 / (2 * order) as f64;
            let (pr, pi) = (cos(angle) * bw / 2.0, sin(angle) * bw / 2.0);
            let (zr, zi) = (pr * pr - pi * pi - wo2, 2.0 * pr * pi);
            let (size, turn) = (sqrt(sqrt(zr * zr + zi * zi)), atan2(zi, zr) / 2.0);
            let (rr, ri) = (size * cos(turn), size * sin(turn));
            for sign in [1.0, -1.0] {
                let (sr, si) = (pr + sign * rr, pi + sign * ri);
                let (nr, ni, dr, di) = (4.0 + sr, si, 4.0 - sr, -si);
                let den = dr * dr + di * di;
                let (qr, qi) = ((nr * dr + ni * di) / den, (ni * dr - nr * di) / den);
                band.a[at] = [-2.0 * qr, qr * qr + qi * qi];
                at += 1;
            }
        }
        // The strength of white noise after it is the strength of its impulse response.
        let mut probe = band;
        probe.norm = 1.0;
        let mut energy = 0.0;
        for n in 0..4096 {
            let y = probe.step(if n == 0 { 1.0 } else { 0.0 });
            energy += y * y;
        }
        band.norm = 1.0 / (sqrt(energy) + 1e-12);
        band
    }

    #[inline]
    pub(crate) fn step(&mut self, x: f64) -> f64 {
        let mut y = x;
        for i in 0..self.sections {
            let [a1, a2] = self.a[i];
            let z = &mut self.z[i];
            let out = y + z[0];
            z[0] = crate::math::flush(z[1] - a1 * out);
            z[1] = crate::math::flush(-y - a2 * out);
            y = out;
        }
        y
    }

    #[inline]
    pub(crate) fn run(&mut self, x: f64) -> f64 {
        self.step(x) * self.norm
    }
}

/// e^(-k t), one sample at a time.
#[derive(Clone, Copy, Default)]
pub(crate) struct Fall {
    pub(crate) now: f64,
    by: f64,
}

impl Fall {
    pub(crate) fn new(k: f64) -> Fall {
        Fall { now: 1.0, by: exp(-k / RATE) }
    }
    #[inline]
    pub(crate) fn tick(&mut self) -> f64 {
        let now = self.now;
        self.now = crate::math::flush(self.now * self.by);
        now
    }
}
