//! Short-time Fourier analysis and resynthesis for the offline repairs: square
//! root Hann windows on both sides (J. B. Allen and L. R. Rabiner, "A unified
//! approach to short-time Fourier analysis and synthesis", Proc. IEEE 65(11),
//! 1977), so frames that are not touched add back to the input.

use crate::math::{cos, sqrt, PI};
use crate::tools::multiband::crossover::fft::Fft;

pub struct Stft {
    pub size: usize,
    pub hop: usize,
    window: Vec<f32>,
    fft: Fft,
    norm: f32,
}

impl Stft {
    /// `hop` divides `size` at least twice.
    pub fn new(size: usize, hop: usize) -> Stft {
        let window = (0..size).map(|i| sqrt(0.5 - 0.5 * cos(2.0 * PI * i as f64 / size as f64)) as f32).collect();
        Stft { size, hop, window, fft: Fft::new(size), norm: (2 * hop) as f32 / size as f32 }
    }

    pub fn bins(&self) -> usize {
        self.size / 2 + 1
    }

    /// Frames needed so that every sample is covered as often as every other.
    pub fn frames(&self, len: usize) -> usize {
        (len + self.size - self.hop).div_ceil(self.hop)
    }

    /// The first sample of frame `k`; negative at the start.
    pub fn start(&self, k: usize) -> isize {
        (k * self.hop) as isize - (self.size - self.hop) as isize
    }

    /// The sample at the middle of frame `k`.
    pub fn centre(&self, k: usize) -> isize {
        self.start(k) + (self.size / 2) as isize
    }

    /// Spectrum of frame `k` into `re` and `im`, both `size` long.
    pub fn analyze(&self, x: &[f32], k: usize, re: &mut [f32], im: &mut [f32]) {
        let start = self.start(k);
        for i in 0..self.size {
            let at = start + i as isize;
            re[i] = if at >= 0 && (at as usize) < x.len() { x[at as usize] * self.window[i] } else { 0.0 };
            im[i] = 0.0;
        }
        self.fft.run(re, im);
    }

    /// Turn the lower half of a spectrum back into samples and add them to `out`.
    pub fn add(&self, re: &mut [f32], im: &mut [f32], k: usize, out: &mut [f32]) {
        for i in 1..self.size / 2 {
            re[self.size - i] = re[i];
            im[self.size - i] = -im[i];
        }
        self.fft.back(re, im);
        let start = self.start(k);
        for i in 0..self.size {
            let at = start + i as isize;
            if at >= 0 && (at as usize) < out.len() {
                out[at as usize] += re[i] * self.window[i] * self.norm;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn untouched_frames_add_back_to_the_input() {
        let x: Vec<f32> = (0..5000).map(|i| ((i * 71 % 211) as f32 / 211.0) - 0.5).collect();
        for (size, hop) in [(2048, 512), (1024, 256), (512, 64)] {
            let stft = Stft::new(size, hop);
            let worst = |gain: f32| {
                let mut out = vec![0.0; x.len()];
                let (mut re, mut im) = (vec![0.0; size], vec![0.0; size]);
                for k in 0..stft.frames(x.len()) {
                    stft.analyze(&x, k, &mut re, &mut im);
                    re.iter_mut().chain(im.iter_mut()).for_each(|v| *v *= gain);
                    stft.add(&mut re, &mut im, k, &mut out);
                }
                x.iter().zip(&out).map(|(a, b)| (a - b).abs()).fold(0.0, f32::max)
            };
            assert!(worst(1.0) < 1e-5, "{size}: {}", worst(1.0));
            assert!(worst(0.9) > 1e-2, "a changed spectrum must show");
        }
    }
}
