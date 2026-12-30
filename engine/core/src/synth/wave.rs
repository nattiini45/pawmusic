//! The wave synths: sine, triangle, square, saw, pad and sub bass. Each shape is a set of band-limited
//! single cycles, so no harmonic lands above half the sample rate, read with a phase kept in 64 bits and
//! wrapped every cycle, so a held note stays as clean as a new one.

use super::{hz, wrap, RATE};
use crate::math::{cos, exp, pow, PI};
use crate::tools::multiband::crossover::fft::Fft;

pub(crate) const SIZE: usize = 8192;
/// Cycles of a sixth of an octave each, from `LOWEST` up.
const LEVELS: usize = 70;
const LOWEST: f64 = 8.0;
/// No harmonic of a cycle goes higher than this at the top of its range, short of half the sample rate.
const TOP: f64 = 23500.0;
/// Harmonics fade out from here to `GONE`, so none appears or vanishes at once.
const FADE: f64 = 18000.0;
const GONE: f64 = 20000.0;

/// One cycle from its sine harmonics, with a point before and two after for reading between points.
pub(crate) fn cycle(fft: &Fft, harmonic: impl Fn(usize) -> f64, count: usize) -> Vec<f32> {
    let (mut re, mut im) = (vec![0.0f32; SIZE], vec![0.0f32; SIZE]);
    for h in 1..=count.min(SIZE / 2 - 1) {
        let a = (harmonic(h) * 0.5) as f32;
        im[h] = -a;
        im[SIZE - h] = a;
    }
    fft.run(&mut im, &mut re);
    let mut out = Vec::with_capacity(SIZE + 3);
    out.push(re[SIZE - 1]);
    out.extend_from_slice(&re);
    out.push(re[0]);
    out.push(re[1]);
    out
}

/// Four-point reading of a cycle at `phase`, 0 to 1.
#[inline]
pub(crate) fn read(table: &[f32], phase: f64) -> f64 {
    let x = phase * SIZE as f64;
    let i = (x as usize).min(SIZE - 1);
    let t = x - i as f64;
    let (a, b, c, d) = (f64::from(table[i]), f64::from(table[i + 1]), f64::from(table[i + 2]), f64::from(table[i + 3]));
    b + 0.5 * t * (c - a + t * (2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a)))
}

/// The cycle of each sixth of an octave of a shape with harmonics `amp(h, f)` at its middle frequency `f`.
pub(crate) fn levels(fft: &Fft, amp: impl Fn(usize, f64) -> f64) -> Vec<Vec<f32>> {
    (0..LEVELS)
        .map(|i| {
            let above = LOWEST * pow(2.0, (i + 1) as f64 / 6.0);
            let centre = LOWEST * pow(2.0, (i as f64 + 0.5) / 6.0);
            let fade = |h: usize| {
                let x = ((h as f64 * centre - FADE) / (GONE - FADE)).clamp(0.0, 1.0);
                let w = cos(x * PI / 2.0);
                w * w
            };
            cycle(fft, |h| amp(h, centre) * fade(h), (TOP / above) as usize)
        })
        .collect()
}

/// The level for a frequency and how far it has gone toward the next one up.
#[inline]
pub(crate) fn level_of(f: f64) -> (usize, f64) {
    let x = (6.0 * libm::log2(f / LOWEST)).clamp(0.0, (LEVELS - 1) as f64 - 1e-9);
    (x as usize, x - (x as usize) as f64)
}

fn odd_saw(h: usize) -> f64 {
    if h % 2 == 1 { 1.0 / h as f64 } else { 0.0 }
}

fn triangle(h: usize) -> f64 {
    if h % 2 == 0 {
        return 0.0;
    }
    let sign = if (h / 2) % 2 == 0 { 1.0 } else { -1.0 };
    8.0 / (PI * PI) * sign / (h * h) as f64
}

/// A square cycle of every sixth of an octave, for the drum kit's metal.
pub(crate) fn squares(fft: &Fft) -> Vec<Vec<f32>> {
    levels(fft, |h, _| odd_saw(h))
}

#[derive(Clone, Copy, PartialEq)]
enum Shape {
    Sine,
    Triangle,
    Square,
    Saw,
    Pad,
    Sub,
}

pub(crate) struct Waves {
    shape: Shape,
    /// The few harmonics of `clean` saw and square, chosen by the note, not by the frequency.
    clean: bool,
    tables: Vec<Vec<f32>>,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Voice {
    phase: f64,
    second: f64,
    /// Cycles per sample without the wheel.
    step: f64,
    ratio: f64,
    level: usize,
    toward: f64,
    gain: f64,
    /// What is left of the sub bass's starting bend.
    bend: f64,
}

impl Waves {
    pub(crate) fn new(name: &str, tone: usize) -> Waves {
        let shape = match name {
            "triangle" => Shape::Triangle,
            "square" => Shape::Square,
            "saw" => Shape::Saw,
            "pad" => Shape::Pad,
            "sub_bass" => Shape::Sub,
            _ => Shape::Sine,
        };
        let fft = Fft::new(SIZE);
        let clean = tone == 2 && matches!(shape, Shape::Saw | Shape::Square);
        // warm: two poles of low-pass at five times the note, 3.5 kHz at least.
        let warm = |h: usize, f: f64| {
            if tone != 0 {
                return 1.0;
            }
            let x = h as f64 * f / (5.0 * f).max(3500.0);
            1.0 / crate::math::sqrt(1.0 + x * x * x * x)
        };
        let tables = if name.is_empty() {
            Vec::new()
        } else {
            match shape {
                Shape::Sine => vec![cycle(&fft, |_| 1.0, 1)],
                Shape::Sub => vec![cycle(&fft, |h| [1.0, 0.28, 0.12][h - 1], 3)],
                Shape::Pad => vec![cycle(&fft, |h| [1.0, 0.35, 0.15][h - 1], 3)],
                Shape::Triangle => levels(&fft, |h, _| triangle(h)),
                Shape::Saw if clean => (1..=10).map(|n| cycle(&fft, |h| 1.0 / h as f64, n)).collect(),
                Shape::Square if clean => (1..=10).map(|n| cycle(&fft, odd_saw, n)).collect(),
                Shape::Saw => levels(&fft, |h, f| warm(h, f) / h as f64),
                Shape::Square => levels(&fft, |h, f| warm(h, f) * odd_saw(h)),
            }
        };
        Waves { shape, clean, tables }
    }

    pub(crate) fn voice(&self, pitch: u8, velocity: f32, ratio: f64) -> Voice {
        let f = hz(pitch);
        let level = match self.shape {
            Shape::Sine => 0.38,
            Shape::Triangle => 0.38,
            Shape::Square => 0.34,
            Shape::Saw => 0.28,
            Shape::Pad => 0.24,
            Shape::Sub => 0.42,
        };
        let mut v = Voice {
            step: f / RATE,
            ratio: 0.0,
            gain: level * pow(f64::from(velocity) / 127.0, 1.35),
            second: wrap(0.4 / (2.0 * PI)),
            bend: 0.04,
            ..Voice::default()
        };
        if self.clean {
            let most = if self.shape == Shape::Square { 9 } else { 10 };
            v.level = ((16000.0 / f.max(20.0)) as usize).clamp(1, most) - 1;
        }
        self.tune(&mut v, ratio);
        v
    }

    fn tune(&self, v: &mut Voice, ratio: f64) {
        v.ratio = ratio;
        if !self.clean && matches!(self.shape, Shape::Triangle | Shape::Square | Shape::Saw) {
            (v.level, v.toward) = level_of(v.step * ratio * RATE);
        }
    }

    #[inline]
    pub(crate) fn run(&self, v: &mut Voice, ratio: f64) -> [f64; 2] {
        if ratio != v.ratio {
            self.tune(v, ratio);
        }
        let step = v.step * v.ratio;
        let out = match self.shape {
            Shape::Pad => {
                let t = &self.tables[0];
                [read(t, v.phase) * v.gain, read(t, v.second) * v.gain]
            }
            Shape::Sub => {
                let x = read(&self.tables[0], wrap(v.phase + (0.04 - v.bend) / (2.0 * PI))) * v.gain;
                v.bend *= exp(-45.0 / RATE);
                [x, x]
            }
            _ => {
                let mut x = read(&self.tables[v.level], v.phase);
                if v.toward > 0.0 {
                    x += v.toward * (read(&self.tables[v.level + 1], v.phase) - x);
                }
                [x * v.gain, x * v.gain]
            }
        };
        if self.shape == Shape::Pad {
            // Two slightly detuned voices, one a side.
            v.phase = wrap(v.phase + step * 0.997);
            v.second = wrap(v.second + step * 1.003);
        } else {
            v.phase = wrap(v.phase + step);
        }
        out
    }
}
