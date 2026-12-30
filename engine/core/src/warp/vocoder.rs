//! A phase vocoder with identity phase locking (J. Laroche and M. Dolson,
//! "Improved phase vocoder time-scale modification of audio", IEEE Transactions
//! on Speech and Audio Processing 7, 1999): the bins around each spectral peak
//! turn by one angle, so a partial keeps its shape. A peak that rises sharply
//! starts again from the recorded phase (after A. Roebel, "A new approach to
//! transient processing in the phase vocoder", DAFx 2003).
//!
//! Frames are worked out from a fixed grid. The turns add up only since the last
//! reset, so any part of the result can be made on its own and is bit for bit the
//! part of the whole.

use super::{Map, Pair, Span};
use crate::math::{atan2, cos, sin, PI};
use crate::tools::multiband::crossover::fft::Fft;

/// A rise of 6 dB against one hop earlier starts a peak again.
const RESET: f32 = 1.995;
/// On a hit, any peak no more than 20 dB below where it was starts again.
const RESET_AT_HIT: f32 = 0.1;

pub struct Settings {
    pub size: usize,
    pub hop: usize,
}

/// One complex transform of both channels, and their spectra taken apart.
pub struct Both {
    fft: Fft,
    window: Vec<f32>,
    re: Vec<f32>,
    im: Vec<f32>,
}

/// Bins 0..=size/2 of the two channels: [re, im] each.
#[derive(Clone)]
pub struct Spectrum {
    pub re: [Vec<f32>; 2],
    pub im: [Vec<f32>; 2],
}

impl Spectrum {
    pub fn new(size: usize) -> Spectrum {
        let bins = size / 2 + 1;
        let zero = || [vec![0.0f32; bins], vec![0.0f32; bins]];
        Spectrum { re: zero(), im: zero() }
    }

    pub fn power(&self, c: usize, k: usize) -> f32 {
        self.re[c][k] * self.re[c][k] + self.im[c][k] * self.im[c][k]
    }
}

impl Both {
    pub fn new(size: usize) -> Both {
        let window = (0..size).map(|i| (0.5 - 0.5 * cos(2.0 * PI * i as f64 / size as f64)) as f32).collect();
        Both { fft: Fft::new(size), window, re: vec![0.0; size], im: vec![0.0; size] }
    }

    pub fn window(&self) -> &[f32] {
        &self.window
    }

    /// The windowed spectrum centred on sample `centre` of `x`, with time zero at
    /// the centre.
    pub fn forward(&mut self, x: &Span, centre: i64, out: &mut Spectrum) {
        let n = self.window.len();
        let from = centre - (n / 2) as i64;
        for i in 0..n {
            let at = (i + n / 2) % n;
            let (l, r) = x.get(from + i as i64);
            self.re[at] = l * self.window[i];
            self.im[at] = r * self.window[i];
        }
        self.fft.run(&mut self.re, &mut self.im);
        for k in 0..=n / 2 {
            let m = (n - k) % n;
            out.re[0][k] = 0.5 * (self.re[k] + self.re[m]);
            out.im[0][k] = 0.5 * (self.im[k] - self.im[m]);
            out.re[1][k] = 0.5 * (self.im[k] + self.im[m]);
            out.im[1][k] = 0.5 * (self.re[m] - self.re[k]);
        }
    }

    /// Back to samples, windowed once more and added at `centre` into `out`, with
    /// the window's square added to `weight`. `out` starts at sample `first`.
    pub fn add(&mut self, y: &Spectrum, centre: i64, first: i64, out: &mut Pair, weight: &mut [f32]) {
        let n = self.window.len();
        for k in 0..=n / 2 {
            let edge = k == 0 || k == n / 2;
            let (a, mut b) = (y.re[0][k], y.im[0][k]);
            let (c, mut d) = (y.re[1][k], y.im[1][k]);
            if edge {
                (b, d) = (0.0, 0.0);
            }
            self.re[k] = a - d;
            self.im[k] = b + c;
            if !edge {
                self.re[n - k] = a + d;
                self.im[n - k] = c - b;
            }
        }
        self.fft.back(&mut self.re, &mut self.im);
        let from = centre - (n / 2) as i64;
        for i in 0..n {
            let t = from + i as i64 - first;
            if t < 0 || t >= weight.len() as i64 {
                continue;
            }
            let at = (i + n / 2) % n;
            let w = self.window[i];
            out[0][t as usize] += self.re[at] * w;
            out[1][t as usize] += self.im[at] * w;
            weight[t as usize] += w * w;
        }
    }
}

/// Divides the overlapped frames by what their windows add up to.
pub fn settle(out: &mut Pair, weight: &[f32]) {
    for c in out.iter_mut() {
        for (v, w) in c.iter_mut().zip(weight) {
            *v /= w.max(1e-3);
        }
    }
}

/// `x` moved along `map` (output to source), output samples `from..to`. `hits`
/// are output positions where a sound starts; `resets` the frames that begin
/// again from the recording, rising, frame 0 among them.
pub fn stretch(x: &Span, map: &Map, len: usize, hits: &[f64], resets: &[usize], s: &Settings, from: usize, to: usize) -> Pair {
    let (n, hop) = (s.size, s.hop);
    let bins = n / 2 + 1;
    let mut out = [vec![0.0f32; to - from], vec![0.0f32; to - from]];
    let mut weight = vec![0.0f32; to - from];
    if to <= from {
        return out;
    }
    let frames = len.div_ceil(hop) + 1;
    let first = from.saturating_sub(n / 2) / hop;
    let last = ((to + n / 2) / hop + 1).min(frames - 1);
    let start = resets.iter().copied().take_while(|&f| f <= first).last().unwrap_or(0);
    let mut both = Both::new(n);
    let (mut now, mut before, mut earlier, mut made) = (Spectrum::new(n), Spectrum::new(n), Spectrum::new(n), Spectrum::new(n));
    let mut turn = vec![0.0f64; bins];
    let mut next_turn = vec![0.0f64; bins];
    let mut magnitude = vec![0.0f32; bins];
    let mut peaks = Vec::new();
    let mut reset_at = resets.partition_point(|&f| f < start);
    let mut hit_at = 0;
    for f in start..=last {
        let centre = (f * hop) as i64;
        let source = crate::math::round(map.at(centre as f64)) as i64;
        both.forward(x, source, &mut now);
        both.forward(x, source - hop as i64, &mut earlier);
        let fresh_start = f == start || resets.get(reset_at) == Some(&f);
        while resets.get(reset_at).is_some_and(|&r| r <= f) {
            reset_at += 1;
        }
        while hit_at < hits.len() && hits[hit_at] < centre as f64 {
            hit_at += 1;
        }
        let at_hit = hits.get(hit_at).is_some_and(|&h| h - (centre as f64) < n as f64 / 4.0);
        let limit = if at_hit { RESET_AT_HIT } else { RESET };
        for k in 0..bins {
            magnitude[k] = crate::math::sqrt(now.power(0, k) as f64) as f32 + crate::math::sqrt(now.power(1, k) as f64) as f32;
        }
        peaks.clear();
        let a = &magnitude;
        for k in 2..bins - 2 {
            if a[k] > a[k - 1] && a[k] >= a[k + 1] && a[k] > a[k - 2] && a[k] >= a[k + 2] {
                peaks.push(k);
            }
        }
        next_turn.fill(0.0);
        let mut low = 0;
        for (i, &p) in peaks.iter().enumerate() {
            // A peak's bins reach to the quietest bin before the next one.
            let high = match peaks.get(i + 1) {
                Some(&q) => (p..q).fold(p, |m, k| if magnitude[k] < magnitude[m] { k } else { m }),
                None => bins,
            };
            // The angle is read off the sum of the channels, or off the louder one where
            // they cancel (20 dB down); both channels turn by it, so the picture stays in place.
            let louder = usize::from(now.power(1, p) > now.power(0, p));
            let both_of = |s: &Spectrum| (s.re[0][p] as f64 + s.re[1][p] as f64, s.im[0][p] as f64 + s.im[1][p] as f64);
            let (sr, si) = both_of(&now);
            let c = if sr * sr + si * si < 0.01 * now.power(louder, p) as f64 { Some(louder) } else { None };
            let read = |s: &Spectrum| match c {
                Some(c) => (s.re[c][p] as f64, s.im[c][p] as f64),
                None => both_of(s),
            };
            let (nr, ni) = read(&now);
            let (er, ei) = read(&earlier);
            let rose = nr * nr + ni * ni > limit as f64 * limit as f64 * (er * er + ei * ei + 1e-24);
            let angle = if fresh_start || rose {
                0.0
            } else {
                // What the partial advanced over one hop, on top of what the frame before was turned.
                let (ar, ai) = read(&before);
                let t = turn[p] + atan2(ai * er - ar * ei, ar * er + ai * ei);
                t - 2.0 * PI * crate::math::round(t / (2.0 * PI))
            };
            next_turn[low..high].fill(angle);
            low = high;
        }
        std::mem::swap(&mut turn, &mut next_turn);
        if f >= first {
            let (mut last_angle, mut cs, mut sn) = (0.0f64, 1.0f32, 0.0f32);
            for k in 0..bins {
                if turn[k] != last_angle {
                    last_angle = turn[k];
                    cs = cos(last_angle) as f32;
                    sn = sin(last_angle) as f32;
                }
                for c in 0..2 {
                    let (r, i) = (now.re[c][k], now.im[c][k]);
                    made.re[c][k] = r * cs - i * sn;
                    made.im[c][k] = r * sn + i * cs;
                }
            }
            both.add(&made, centre, from as i64, &mut out, &mut weight);
        }
        std::mem::swap(&mut before, &mut now);
    }
    settle(&mut out, &weight);
    out
}

/// The recorded spectrum over time with new phases, so a stretched tail stays
/// noise (noise substitution, after X. Serra and J. O. Smith, "Spectral modeling
/// synthesis", Computer Music Journal 14, 1990). Both channels turn by the same
/// angles, and every frame's angles come from its number alone.
pub fn fresh_noise(x: &Span, map: &Map, len: usize, from: usize, to: usize) -> Pair {
    const SIZE: usize = 1024;
    const HOP: usize = 256;
    let mut out = [vec![0.0f32; to - from], vec![0.0f32; to - from]];
    let mut weight = vec![0.0f32; to - from];
    if to <= from {
        return out;
    }
    let frames = len.div_ceil(HOP) + 1;
    let first = from.saturating_sub(SIZE / 2) / HOP;
    let last = ((to + SIZE / 2) / HOP + 1).min(frames - 1);
    let mut both = Both::new(SIZE);
    let mut now = Spectrum::new(SIZE);
    let turns: Vec<(f32, f32)> = (0..1024).map(|i| (cos(2.0 * PI * i as f64 / 1024.0) as f32, sin(2.0 * PI * i as f64 / 1024.0) as f32)).collect();
    for f in first..=last {
        let centre = (f * HOP) as i64;
        both.forward(x, crate::math::round(map.at(centre as f64)) as i64, &mut now);
        for k in 0..=SIZE / 2 {
            let mut h = (f as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (k as u64).wrapping_mul(0xC2B2_AE3D_27D4_EB4F);
            h = (h ^ (h >> 29)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            let (cs, sn) = turns[(h >> 54) as usize];
            for c in 0..2 {
                let (r, i) = (now.re[c][k], now.im[c][k]);
                now.re[c][k] = r * cs - i * sn;
                now.im[c][k] = r * sn + i * cs;
            }
        }
        both.add(&now, centre, from as i64, &mut out, &mut weight);
    }
    settle(&mut out, &weight);
    // Frames with new phases add in power, not in amplitude.
    let gain = crate::math::sqrt((SIZE / HOP) as f64) as f32;
    out.iter_mut().for_each(|c| c.iter_mut().for_each(|v| *v *= gain));
    out
}
