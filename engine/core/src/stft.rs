//! A short-time spectrum for analysis. Owner: part F. Nothing here sits in the
//! audio path, so it adds no delay.
//!
//! The transform is the radix-2 method of J. Cooley and J. Tukey, "An algorithm
//! for the machine calculation of complex Fourier series", 1965, with a Hann
//! window (F. Harris, "On the use of windows for harmonic analysis", 1978).

use crate::math::{cos, sin, PI};

/// A complex transform of one fixed power-of-two size.
pub struct Fft {
    n: usize,
    /// cos and -sin for every stage, one stage after the other, so the inner
    /// loop walks straight through them.
    turns: Vec<(f64, f64)>,
    /// Where every sample goes before the butterflies (bits reversed).
    swaps: Vec<(u32, u32)>,
}

impl Fft {
    pub fn new(n: usize) -> Fft {
        assert!(n.is_power_of_two() && n >= 2, "the size is a power of two");
        let mut turns = Vec::with_capacity(n);
        let mut len = 2;
        while len <= n {
            for k in 0..len / 2 {
                let a = 2.0 * PI * k as f64 / len as f64;
                turns.push((cos(a), -sin(a)));
            }
            len *= 2;
        }
        let bits = n.trailing_zeros();
        let swaps = (0..n as u32).map(|i| (i, i.reverse_bits() >> (32 - bits))).filter(|&(i, j)| i < j).collect();
        Fft { n, turns, swaps }
    }

    /// Forward transform in place.
    pub fn forward(&self, re: &mut [f64], im: &mut [f64]) {
        let n = self.n;
        assert!(re.len() == n && im.len() == n);
        for &(i, j) in &self.swaps {
            re.swap(i as usize, j as usize);
            im.swap(i as usize, j as usize);
        }
        let mut half = 1;
        let mut at = 0;
        while half < n {
            let turns = &self.turns[at..at + half];
            for (re, im) in re.chunks_exact_mut(2 * half).zip(im.chunks_exact_mut(2 * half)) {
                let (ra, rb) = re.split_at_mut(half);
                let (ia, ib) = im.split_at_mut(half);
                for ((((&(wr, wi), ra), rb), ia), ib) in turns.iter().zip(ra).zip(rb).zip(ia).zip(ib) {
                    let (tr, ti) = (*rb * wr - *ib * wi, *rb * wi + *ib * wr);
                    *rb = *ra - tr;
                    *ib = *ia - ti;
                    *ra += tr;
                    *ia += ti;
                }
            }
            at += half;
            half *= 2;
        }
    }
}

/// Power spectra of a stereo signal, one every `hop` samples. Frame `k` is
/// centred on sample `k * hop`.
pub struct Spectra {
    fft: Fft,
    window: Vec<f64>,
    hop: usize,
    /// Both channels, the newest samples last.
    held: [Vec<f64>; 2],
    re: Vec<f64>,
    im: Vec<f64>,
    power: Vec<f64>,
    scale: f64,
}

impl Spectra {
    pub fn new(size: usize, hop: usize) -> Spectra {
        let window: Vec<f64> = (0..size).map(|i| 0.5 - 0.5 * cos(2.0 * PI * i as f64 / size as f64)).collect();
        let energy: f64 = window.iter().map(|w| w * w).sum();
        let held = [vec![0.0; size / 2], vec![0.0; size / 2]];
        // Bins sum to the mean square of one channel, averaged over both.
        let scale = 1.0 / (size as f64 * energy);
        Spectra { fft: Fft::new(size), window, hop, held, re: vec![0.0; size], im: vec![0.0; size], power: vec![0.0; size / 2 + 1], scale }
    }

    pub fn bins(&self) -> usize {
        self.power.len()
    }

    /// Takes more audio and calls `frame` for every spectrum it completes.
    pub fn push(&mut self, left: &[f32], right: &[f32], mut frame: impl FnMut(&[f64])) {
        let n = self.window.len();
        for (&l, &r) in left.iter().zip(right) {
            let finite = |x: f32| if x.is_finite() { x as f64 } else { 0.0 };
            self.held[0].push(finite(l));
            self.held[1].push(finite(r));
            if self.held[0].len() < n {
                continue;
            }
            // Both real channels go through one complex transform.
            for i in 0..n {
                self.re[i] = self.held[0][i] * self.window[i];
                self.im[i] = self.held[1][i] * self.window[i];
            }
            self.fft.forward(&mut self.re, &mut self.im);
            for k in 0..=n / 2 {
                let m = (n - k) % n;
                let both = self.re[k] * self.re[k] + self.im[k] * self.im[k] + self.re[m] * self.re[m] + self.im[m] * self.im[m];
                // Half for the two channels; bins inside stand for two sides.
                let sides = if k == 0 || k == n / 2 { 1.0 } else { 2.0 };
                self.power[k] = 0.25 * both * sides * self.scale;
            }
            frame(&self.power);
            for c in &mut self.held {
                c.drain(..self.hop);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn worst(n: usize, transform: impl Fn(&mut [f64], &mut [f64])) -> f64 {
        let x: Vec<f64> = (0..n).map(|i| ((i * 37 + 11) % 101) as f64 / 101.0 - 0.5).collect();
        let y: Vec<f64> = (0..n).map(|i| ((i * 53 + 7) % 97) as f64 / 97.0 - 0.5).collect();
        let (mut re, mut im) = (x.clone(), y.clone());
        transform(&mut re, &mut im);
        let mut worst = 0.0f64;
        for k in 0..n {
            let (mut a, mut b) = (0.0, 0.0);
            for t in 0..n {
                let w = -2.0 * PI * (k * t) as f64 / n as f64;
                a += x[t] * cos(w) - y[t] * sin(w);
                b += x[t] * sin(w) + y[t] * cos(w);
            }
            worst = worst.max((re[k] - a).abs()).max((im[k] - b).abs());
        }
        worst
    }

    #[test]
    fn the_transform_matches_the_direct_sum() {
        let fft = Fft::new(64);
        assert!(worst(64, |r, i| fft.forward(r, i)) < 1e-9);
        // The same check fails on a transform with one turn wrong.
        let mut wrong = Fft::new(64);
        wrong.turns[5].1 = -wrong.turns[5].1;
        assert!(wrong.turns[5].1 != 0.0, "the planted fault changes something");
        assert!(worst(64, |r, i| wrong.forward(r, i)) > 1e-3);
    }

    fn level(amplitude: f64, hz: f64, broken: bool) -> f64 {
        let mut s = Spectra::new(4096, 2048);
        if broken {
            s.scale *= 2.0;
        }
        let x: Vec<f32> = (0..48000).map(|i| (amplitude * sin(2.0 * PI * hz * i as f64 / 48000.0)) as f32).collect();
        let mut sum = 0.0;
        let mut frames = 0;
        s.push(&x, &x, |p| {
            if frames > 0 {
                sum += p.iter().sum::<f64>();
            }
            frames += 1;
        });
        sum / (frames - 1) as f64
    }

    #[test]
    fn the_bins_sum_to_the_mean_square() {
        let right = |x: f64| (x - 0.125).abs() < 1e-3;
        assert!(right(level(0.5, 997.0, false)), "{}", level(0.5, 997.0, false));
        assert!(!right(level(0.5, 997.0, true)), "a doubled scale must fail");
    }
}
