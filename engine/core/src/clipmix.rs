//! Gain, fades and level lines of one clip, and laying it onto a track. Python and
//! Live call the same build of this, so a clip sounds the same in both.

use crate::math::{cos, db_to_lin, sin, PI};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shape {
    /// sin² in, cos² out: two equal signals crossfaded add up to themselves. The
    /// shape songs have always had.
    EqualGain,
    /// sin in, cos out: two unrelated signals crossfaded keep their power.
    EqualPower,
    Linear,
    /// Starts gently and ends steeply.
    Slow,
    /// Starts steeply and ends gently.
    Fast,
}

impl Shape {
    pub fn parse(name: &str) -> Option<Shape> {
        match name {
            "equal_gain" => Some(Shape::EqualGain),
            "equal_power" => Some(Shape::EqualPower),
            "linear" => Some(Shape::Linear),
            "slow" => Some(Shape::Slow),
            "fast" => Some(Shape::Fast),
            _ => None,
        }
    }

    /// Fade-in gain at `t` from 0 (silent end) to 1 (full). A fade-out reads it backwards.
    pub fn gain(self, t: f64) -> f64 {
        let t = t.clamp(0.0, 1.0);
        match self {
            Shape::EqualGain => {
                let s = sin(PI * 0.5 * t);
                s * s
            }
            Shape::EqualPower => sin(PI * 0.5 * t),
            Shape::Linear => t,
            Shape::Slow => t * t,
            Shape::Fast => 1.0 - (1.0 - t) * (1.0 - t),
        }
    }

    /// Fade-out gain at `t` from 0 (full) to 1 (silent).
    pub fn fall(self, t: f64) -> f64 {
        let t = t.clamp(0.0, 1.0);
        match self {
            Shape::EqualGain => {
                let c = cos(PI * 0.5 * t);
                c * c
            }
            Shape::EqualPower => cos(PI * 0.5 * t),
            _ => self.gain(1.0 - t),
        }
    }
}

/// A drawn line: (sample in the clip, dB), in rising order. It holds the first
/// value before the first point and the last one after the last.
pub type Line = Vec<(f64, f64)>;

#[derive(Clone, Debug)]
pub struct Envelope {
    pub gain_db: f64,
    pub fade_in: usize,
    pub fade_out: usize,
    pub in_shape: Shape,
    pub out_shape: Shape,
    /// Lines add in dB: the drawn level line and the words' levels are separate ones.
    pub lines: Vec<Line>,
}

impl Default for Envelope {
    fn default() -> Self {
        Envelope { gain_db: 0.0, fade_in: 0, fade_out: 0, in_shape: Shape::EqualGain, out_shape: Shape::EqualGain, lines: Vec::new() }
    }
}

fn line_db(line: &Line, at: f64, from: &mut usize) -> f64 {
    let n = line.len();
    if n == 0 {
        return 0.0;
    }
    while *from + 1 < n && line[*from + 1].0 <= at {
        *from += 1;
    }
    let (a, da) = line[*from];
    if at <= a || *from + 1 == n {
        return da;
    }
    let (b, db) = line[*from + 1];
    da + (db - da) * (at - a) / (b - a)
}

impl Envelope {
    /// The gain of every sample of a clip `frames` long.
    pub fn gains(&self, frames: usize) -> Vec<f64> {
        let base = db_to_lin(self.gain_db);
        let fade_in = self.fade_in.min(frames);
        let fade_out = self.fade_out.min(frames);
        let mut at = vec![0usize; self.lines.len()];
        let mut out = Vec::with_capacity(frames);
        let mut last_db = f64::NAN;
        let mut last_lin = 1.0;
        for i in 0..frames {
            let mut g = base;
            if fade_in > 1 && i < fade_in {
                g *= self.in_shape.gain(i as f64 / (fade_in - 1) as f64);
            }
            if fade_out > 1 && i >= frames - fade_out {
                g *= self.out_shape.fall((i - (frames - fade_out)) as f64 / (fade_out - 1) as f64);
            }
            if !self.lines.is_empty() {
                let mut db = 0.0;
                for (line, from) in self.lines.iter().zip(at.iter_mut()) {
                    db += line_db(line, i as f64, from);
                }
                if db != last_db {
                    last_db = db;
                    last_lin = db_to_lin(db);
                }
                g *= last_lin;
            }
            out.push(g);
        }
        out
    }
}

/// Adds a clip (interleaved stereo) onto the track at sample `at`, which may be
/// negative. Samples outside the track are dropped.
pub fn mix(track: &mut [f32], clip: &[f32], at: i64, env: &Envelope) {
    let frames = clip.len() / 2;
    let total = (track.len() / 2) as i64;
    let gains = env.gains(frames);
    let first = (-at).max(0) as usize;
    let last = (total - at).clamp(0, frames as i64) as usize;
    for i in first..last {
        let o = (at + i as i64) as usize;
        for ch in 0..2 {
            track[2 * o + ch] += (clip[2 * i + ch] as f64 * gains[i]) as f32;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flat(frames: usize) -> Vec<f32> {
        vec![0.5; frames * 2]
    }

    /// The largest gap between two signals, and where it is.
    fn worst(a: &[f32], b: &[f32]) -> (f32, usize) {
        a.iter().zip(b).enumerate().fold((0.0, 0), |m, (i, (x, y))| if (x - y).abs() > m.0 { ((x - y).abs(), i / 2) } else { m })
    }

    fn crossfade(shape: Shape, overlap: usize) -> Vec<f32> {
        let clip = flat(1000);
        let mut track = vec![0.0; (2000 - overlap) * 2];
        mix(&mut track, &clip, 0, &Envelope { fade_out: overlap, out_shape: shape, ..Default::default() });
        mix(&mut track, &clip, (1000 - overlap) as i64, &Envelope { fade_in: overlap, in_shape: shape, ..Default::default() });
        track
    }

    fn check_equal_gain(shape: Shape) -> Result<(), String> {
        let (gap, at) = worst(&crossfade(shape, 300), &vec![0.5; 1700 * 2]);
        if gap > 1e-6 { Err(format!("a crossfade of one signal with itself dips by {gap} at sample {at}")) } else { Ok(()) }
    }

    #[test]
    fn equal_gain_crossfade_is_transparent_on_one_signal() {
        check_equal_gain(Shape::EqualGain).unwrap();
        // The planted fake: equal power bulges by 41 percent in the middle.
        assert!(check_equal_gain(Shape::EqualPower).is_err());
    }

    fn check_power(shape: Shape) -> Result<(), String> {
        for i in 0..=100 {
            let t = i as f64 / 100.0;
            let p = shape.gain(t).powi(2) + shape.fall(t).powi(2);
            if (p - 1.0).abs() > 1e-9 {
                return Err(format!("power {p} at {t}"));
            }
        }
        Ok(())
    }

    #[test]
    fn equal_power_keeps_power_and_a_linear_fade_does_not() {
        check_power(Shape::EqualPower).unwrap();
        assert!(check_power(Shape::Linear).is_err());
        assert!(check_power(Shape::EqualGain).is_err());
    }

    #[test]
    fn a_clip_without_fades_or_lines_is_added_unchanged() {
        let clip: Vec<f32> = (0..200).map(|i| (i as f32 * 0.37).sin()).collect();
        let mut track = vec![0.0; 300];
        mix(&mut track, &clip, 20, &Envelope::default());
        assert_eq!(&track[40..240], &clip[..]);
        assert!(track[..40].iter().chain(&track[240..]).all(|&v| v == 0.0));
    }

    #[test]
    fn a_negative_start_drops_the_head_only() {
        let clip: Vec<f32> = (0..20).map(|i| i as f32).collect();
        let mut track = vec![0.0; 10];
        mix(&mut track, &clip, -3, &Envelope::default());
        assert_eq!(track, clip[6..16]);
    }

    #[test]
    fn the_line_is_linear_in_db_and_holds_its_ends() {
        let env = Envelope { lines: vec![vec![(10.0, 0.0), (20.0, -20.0)]], ..Default::default() };
        let g = env.gains(30);
        let db = |i: usize| 20.0 * g[i].log10();
        for (i, want) in [(0, 0.0), (10, 0.0), (15, -10.0), (20, -20.0), (29, -20.0)] {
            assert!((db(i) - want).abs() < 1e-9, "sample {i}: {} dB, wanted {want}", db(i));
        }
    }

    #[test]
    fn two_lines_add_in_db() {
        let env = Envelope { lines: vec![vec![(0.0, -3.0)], vec![(0.0, -3.0)]], ..Default::default() };
        assert!((20.0 * env.gains(2)[1].log10() + 6.0).abs() < 1e-9);
    }
}
