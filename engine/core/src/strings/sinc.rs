//! Reads a recording between its samples with a Kaiser-windowed sinc. At the recorded pitch or below it is the
//! reader the space effects use. Above it, the sound revision that asks for it widens the kernel by the step, so
//! what would pass half the sample rate is filtered out instead of folding back as a tone the string never had.

use crate::math::{sin, sqrt, PI};
use crate::tools::reverb::space::sinc_table;

const TAPS: usize = 16;
const PHASES: usize = 256;
/// Zero crossings a side of the widened kernel.
pub const ZEROS: usize = 24;
/// The shorter widened kernel, which rounds off the very top.
pub const SOFT_ZEROS: usize = 8;
/// The widest the kernel is stretched: two octaves above the recording.
const WIDEST: f64 = 4.0;

pub struct Table {
    near: Vec<f32>,
    /// One side of the widened kernel, `PHASES` points per zero crossing; empty keeps the narrow reader.
    wide: Vec<f32>,
    zeros: usize,
}

impl Table {
    /// `zeros` crossings a side for reads above the recorded pitch; 0 reads them as before.
    pub fn new(zeros: usize) -> Table {
        let beta = 8.0;
        let i0 = |x: f64| {
            let (mut sum, mut term) = (1.0, 1.0);
            for k in 1..30 {
                let t: f64 = x / (2.0 * k as f64);
                term *= t * t;
                sum += term;
            }
            sum
        };
        let wide = (0..if zeros > 0 { zeros * PHASES + 2 } else { 0 })
            .map(|q| {
                let u = q as f64 / PHASES as f64;
                if q == 0 {
                    return 1.0;
                }
                if u >= zeros as f64 {
                    return 0.0;
                }
                let r = u / zeros as f64;
                (sin(PI * u) / (PI * u) * i0(beta * sqrt(1.0 - r * r)) / i0(beta)) as f32
            })
            .collect();
        Table { near: sinc_table(), wide, zeros }
    }

    /// Both channels of interleaved `data` at frame `at`, read `step` frames at a time; mono comes out on both.
    #[inline]
    pub fn read(&self, data: &[f32], channels: usize, at: f64, step: f64) -> [f32; 2] {
        if step > 1.0 && self.zeros > 0 {
            return self.read_wide(data, channels, at, step.min(WIDEST));
        }
        let whole = at as usize;
        let phase = (at - whole as f64) * PHASES as f64;
        let row = phase as usize;
        let mix = (phase - row as f64) as f32;
        let (a, b) = self.near[row * TAPS..(row + 2) * TAPS].split_at(TAPS);
        let frames = data.len() / channels;
        let mut out = [0.0f32; 2];
        for k in 0..TAPS {
            let i = (whole + k).wrapping_sub(TAPS / 2 - 1);
            if i >= frames {
                continue;
            }
            let w = a[k] + mix * (b[k] - a[k]);
            let j = i * channels;
            out[0] += w * data[j];
            out[1] += w * data[j + channels - 1];
        }
        out
    }

    fn read_wide(&self, data: &[f32], channels: usize, at: f64, step: f64) -> [f32; 2] {
        let frames = data.len() / channels;
        let reach = self.zeros as f64 * step;
        let first = (at - reach) as isize + 1;
        let last = (at + reach) as isize;
        let scale = PHASES as f64 / step;
        let mut out = [0.0f32; 2];
        let mut total = 0.0f32;
        for i in first..=last {
            let q = (i as f64 - at).abs() * scale;
            let row = q as usize;
            if row + 1 >= self.wide.len() {
                continue;
            }
            let w = self.wide[row] + (q - row as f64) as f32 * (self.wide[row + 1] - self.wide[row]);
            total += w;
            if i < 0 || i as usize >= frames {
                continue;
            }
            let j = i as usize * channels;
            out[0] += w * data[j];
            out[1] += w * data[j + channels - 1];
        }
        let gain = 1.0 / total;
        [out[0] * gain, out[1] * gain]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::lin_to_db;

    /// The strongest tone of a 15 kHz sine read an octave up, which would fold to 18 kHz.
    fn folded(zeros: usize) -> f64 {
        let data: Vec<f32> = (0..96000).map(|i| (0.5 * sin(2.0 * PI * 15000.0 * i as f64 / 48000.0)) as f32).collect();
        let table = Table::new(zeros);
        let out: Vec<f32> = (0..24000).map(|i| table.read(&data, 1, 1000.0 + 2.0 * i as f64, 2.0)[0]).collect();
        lin_to_db(out.iter().fold(0.0, |m: f32, v| m.max(v.abs())).into())
    }

    #[test]
    fn a_read_above_the_recorded_pitch_folds_nothing_back_when_widened() {
        assert!(folded(0) > -7.0, "{}", folded(0));
        assert!(folded(ZEROS) < -90.0, "{}", folded(ZEROS));
    }

    #[test]
    fn a_read_at_or_below_the_recorded_pitch_is_the_same_either_way() {
        let data: Vec<f32> = (0..2000).map(|i| (sin(i as f64 * 0.37) * 0.5) as f32).collect();
        let (old, new) = (Table::new(0), Table::new(ZEROS));
        for step in [0.5, 0.999, 1.0] {
            for i in 0..1000 {
                let at = 20.0 + i as f64 * step;
                assert_eq!(old.read(&data, 1, at, step), new.read(&data, 1, at, step));
            }
        }
    }
}
