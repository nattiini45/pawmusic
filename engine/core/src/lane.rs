//! Automation lanes: points in bars, read at any song sample. Values hold before
//! the first point and after the last one and move in straight lines between,
//! the same as the render's `numpy.interp`.

use crate::tool::RATE;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Curve {
    /// (song sample, value), sorted by position.
    points: Vec<(f64, f64)>,
}

impl Curve {
    /// `points` are (bar, value) pairs.
    pub fn new(mut points: Vec<(f64, f64)>, bar_seconds: f64) -> Curve {
        points.sort_by(|a, b| a.0.total_cmp(&b.0));
        Curve { points: points.into_iter().map(|(bar, v)| (bar * bar_seconds * RATE, v)).collect() }
    }
    pub fn is_empty(&self) -> bool {
        self.points.is_empty()
    }
    pub fn at(&self, sample: f64) -> f64 {
        let p = &self.points;
        let n = p.len();
        if n == 0 {
            return 0.0;
        }
        if sample <= p[0].0 {
            return p[0].1;
        }
        if sample >= p[n - 1].0 {
            return p[n - 1].1;
        }
        let i = p.partition_point(|&(x, _)| x <= sample);
        let (x0, y0) = p[i - 1];
        let (x1, y1) = p[i];
        if x1 == x0 {
            return y1;
        }
        y0 + (y1 - y0) / (x1 - x0) * (sample - x0)
    }
}
