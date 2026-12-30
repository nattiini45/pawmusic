//! A recording taken apart into what rings and what hits, by median filtering
//! its spectrogram (D. Fitzgerald, "Harmonic/percussive separation using median
//! filtering", DAFx 2010), with only the clearly percussive part leaving (J.
//! Driedger, M. Mueller and S. Disch, "Extending harmonic-percussive separation
//! of audio signals", ISMIR 2014). The two parts add up to the recording.

use super::vocoder::{settle, Both, Spectrum};
use super::Span;
use crate::math::sqrt;

const SIZE: usize = 2048;
const HOP: usize = 512;

pub struct Settings {
    /// Frames the ringing part's median spans, and bins the hitting part's: 17 or 31.
    pub span: usize,
    pub margin: f32,
}

pub struct Split {
    pub ringing: Span<'static>,
    pub hitting: Span<'static>,
}

/// Index `i` of `n` mirrored at the ends, the end value repeated.
fn mirrored(i: i64, n: usize) -> usize {
    let n = n as i64;
    let m = i.rem_euclid(2 * n);
    (if m < n { m } else { 2 * n - 1 - m }) as usize
}

const LANES: usize = 4;
type Four = [f32; LANES];

/// Four windows of `N` values side by side, each kept sorted, for running medians.
/// Every step is a comparison, so the four move together as one SIMD word.
struct Running<const N: usize>([Four; N]);

impl<const N: usize> Running<N> {
    fn empty() -> Running<N> {
        Running([[f32::INFINITY; LANES]; N])
    }

    /// Takes `old`, one of the values held, out of each window and puts `new` in.
    #[inline]
    fn replace(&mut self, old: Four, new: Four) {
        let mut below = [f32::NEG_INFINITY; LANES];
        for i in 0..N {
            let next = if i + 1 < N { self.0[i + 1] } else { [f32::INFINITY; LANES] };
            let here = &mut self.0[i];
            for l in 0..LANES {
                // The value at `i` once `old` is out, then `new` let in between it and the one below.
                let rest = if here[l] >= old[l] { next[l] } else { here[l] };
                let lifted = if new[l] > below[l] { new[l] } else { below[l] };
                here[l] = if lifted < rest { lifted } else { rest };
                below[l] = rest;
            }
        }
    }

    /// Fills the windows, which were empty, with `N` values each.
    fn fill(values: impl Iterator<Item = Four>) -> Running<N> {
        let mut out = Running::empty();
        for v in values {
            out.replace([f32::INFINITY; LANES], v);
        }
        out
    }

    #[inline]
    fn middle(&self) -> Four {
        self.0[N / 2]
    }
}
/// The parts of `x` for samples `from..to`, the same there whatever else is asked for.
/// `N` is the span of both medians: frames for the ringing part, bins for the hitting one.
pub fn split(x: &Span, frames_in_all: usize, s: &Settings, from: usize, to: usize) -> Split {
    match s.span {
        31 => split_over::<31>(x, frames_in_all, s.margin, from, to),
        _ => split_over::<17>(x, frames_in_all, s.margin, from, to),
    }
}

fn split_over<const N: usize>(x: &Span, frames_in_all: usize, margin: f32, from: usize, to: usize) -> Split {
    let to = to.min(frames_in_all);
    let from = from.min(to);
    let mut hit = [vec![0.0f32; to - from], vec![0.0f32; to - from]];
    let mut weight = vec![0.0f32; to - from];
    let count = frames_in_all.div_ceil(HOP) + 1;
    let first = from.saturating_sub(SIZE / 2) / HOP;
    let last = ((to + SIZE / 2) / HOP + 1).min(count - 1);
    let half = N as i64 / 2;
    let bins = SIZE / 2 + 1;
    let mut both = Both::new(SIZE);
    // A block of frames at a time, so a long song needs no more room than a short one.
    let mut block = first;
    while to > from && block <= last {
        let end = (block + 255).min(last);
        let frames = end - block + 1;
        // Spectra and magnitudes of the block and of the frames its medians reach into.
        let low = (block as i64 - half).max(0) as usize;
        let high = (end + half as usize).min(count - 1);
        let mut spectra = Vec::with_capacity(high - low + 1);
        let mut magnitude = vec![0.0f32; (high - low + 1) * bins];
        for f in low..=high {
            let mut spectrum = Spectrum::new(SIZE);
            both.forward(x, (f * HOP) as i64, &mut spectrum);
            for k in 0..bins {
                magnitude[(f - low) * bins + k] = (sqrt(spectrum.power(0, k) as f64) + sqrt(spectrum.power(1, k) as f64)) as f32;
            }
            spectra.push(spectrum);
        }
        let at = |f: i64, k: usize| magnitude[(mirrored(f, count) - low) * bins + k];
        // Along time: a window per bin, four bins at once.
        let mut along = vec![0.0f32; frames * bins];
        for k in (0..bins).step_by(LANES) {
            let four = |f: i64| core::array::from_fn(|l| at(f, (k + l).min(bins - 1)));
            let mut w = Running::<N>::fill((block as i64 - half..=block as i64 + half).map(four));
            for i in 0..frames {
                let f = (block + i) as i64;
                if i > 0 {
                    w.replace(four(f - 1 - half), four(f + half));
                }
                let middle = w.middle();
                for l in 0..LANES.min(bins - k) {
                    along[i * bins + k + l] = middle[l];
                }
            }
        }
        // Across the bins: a window per frame, four frames at once.
        let mut across = vec![0.0f32; frames * bins];
        for i in (0..frames).step_by(LANES) {
            let four = |d: i64| core::array::from_fn(|l| magnitude[(block + (i + l).min(frames - 1) - low) * bins + mirrored(d, bins)]);
            let mut w = Running::<N>::fill((-half..=half).map(four));
            for k in 0..bins {
                if k > 0 {
                    w.replace(four(k as i64 - 1 - half), four(k as i64 + half));
                }
                let middle = w.middle();
                for l in 0..LANES.min(frames - i) {
                    across[(i + l) * bins + k] = middle[l];
                }
            }
        }
        for f in block..=end {
            let spectrum = &mut spectra[f - low];
            let row = (f - block) * bins;
            for k in 0..bins {
                let share = ((across[row + k] / (along[row + k] + 1e-20) - margin) / margin).clamp(0.0, 1.0);
                for c in 0..2 {
                    spectrum.re[c][k] *= share;
                    spectrum.im[c][k] *= share;
                }
            }
            both.add(spectrum, (f * HOP) as i64, from as i64, &mut hit, &mut weight);
        }
        block = end + 1;
    }
    settle(&mut hit, &weight);
    let mut rest = [vec![0.0f32; to - from], vec![0.0f32; to - from]];
    for i in 0..to - from {
        let (l, r) = x.get((from + i) as i64);
        rest[0][i] = l - hit[0][i];
        rest[1][i] = r - hit[1][i];
    }
    Split { ringing: Span::owned(from as i64, rest), hitting: Span::owned(from as i64, hit) }
}
