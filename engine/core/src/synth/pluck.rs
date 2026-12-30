//! The pluck: a string of one period fed by a short burst and dulled a little on every round, with a fraction
//! of a sample added by an allpass so it is in tune. The burst holds every harmonic of the period at the same
//! strength, give or take 3 dB, so velocity alone sets how loud a note is.

use super::{hz, Dice, RATE};
use crate::math::{cos, floor, pow, round, sin, sqrt, tan, PI};

/// The longest period, at 20 Hz.
const PERIOD: usize = 2402;
const RING: usize = PERIOD + 2;
/// The right side is this much later than the left, at most.
const SHIFT: usize = 24;

pub(crate) struct Strings {
    bursts: Vec<f32>,
    rings: Vec<f32>,
    spread: Vec<f32>,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Voice {
    period: usize,
    size: usize,
    at: usize,
    index: usize,
    a: f32,
    half: f32,
    passed: f32,
    shift: usize,
    gain: f64,
}

impl Strings {
    pub(crate) fn new(slots: usize) -> Strings {
        Strings { bursts: vec![0.0; slots * PERIOD], rings: vec![0.0; slots * RING], spread: vec![0.0; slots * SHIFT] }
    }

    /// A new stroke in slot `i`. `touch`: softer strokes are darker.
    pub(crate) fn voice(&mut self, i: usize, pitch: u8, velocity: f32, touch: bool, dice: &mut Dice) -> Voice {
        let freq = hz(pitch).max(20.0);
        let period = (round(RATE / freq) as usize).clamp(2, PERIOD);
        let burst = &mut self.bursts[i * PERIOD..i * PERIOD + period];
        burst.fill(0.0);
        let count = period / 2;
        // Scaled so that all harmonics at full strength are as strong as uniform noise; the fundamental is
        // then the same in every stroke.
        let scale = (1.0 / sqrt(3.0)) / sqrt(count as f64 / 2.0);
        let corner = 600.0 * pow(2.0, f64::from(velocity) / 127.0 * 5.0);
        for k in 1..=count {
            let jitter = pow(10.0, (6.0 * dice.next() - 3.0) / 20.0);
            let turn = 2.0 * PI * dice.next();
            let mut strength = if k == 1 { 1.0 } else { jitter };
            if touch {
                let x = k as f64 * freq / corner;
                strength /= sqrt(1.0 + x * x);
            }
            let w = 2.0 * PI * k as f64 / period as f64;
            let (cw, sw) = (cos(w), sin(w));
            let (mut c, mut s) = (cos(turn), sin(turn));
            let amp = strength * scale;
            for x in burst.iter_mut() {
                *x += (amp * c) as f32;
                (c, s) = (c * cw - s * sw, s * cw + c * sw);
            }
        }
        let damp = 0.9965 - 0.0025 * (freq / 900.0).min(1.0);
        let delay = RATE / freq;
        let w = 2.0 * PI * freq / RATE;
        let whole = floor(delay - 1.0).max(1.0);
        let frac = delay - 0.5 - whole;
        let t = tan(w * (1.0 - frac) / 2.0);
        let den = sin(w) - t * cos(w);
        let a = if den.abs() < 1e-15 { (1.0 - frac) / (1.0 + frac) } else { t / den };
        let size = (whole as usize + 2).min(RING);
        self.rings[i * RING..i * RING + size].fill(0.0);
        self.spread[i * SHIFT..(i + 1) * SHIFT].fill(0.0);
        Voice {
            period,
            size,
            at: 0,
            index: 0,
            a: a as f32,
            half: (damp * 0.5) as f32,
            passed: 0.0,
            shift: (period / 8).clamp(2, SHIFT),
            gain: 0.45 * pow(f64::from(velocity) / 127.0, 1.35),
        }
    }

    #[inline]
    pub(crate) fn run(&mut self, i: usize, v: &mut Voice) -> [f64; 2] {
        let ring = &mut self.rings[i * RING..i * RING + v.size];
        let value = v.a * (ring[(v.index + 2) % v.size] - v.passed) + ring[(v.index + 1) % v.size];
        let x = if v.at < v.period { self.bursts[i * PERIOD + v.at] } else { v.half * (value + v.passed) };
        ring[v.index] = crate::math::flush32(x);
        v.passed = crate::math::flush32(value);
        v.index = (v.index + 1) % v.size;
        let spread = &mut self.spread[i * SHIFT..(i + 1) * SHIFT];
        let slot = v.at % v.shift;
        let right = spread[slot];
        spread[slot] = x;
        v.at += 1;
        [f64::from(x) * v.gain, f64::from(right) * v.gain]
    }
}
