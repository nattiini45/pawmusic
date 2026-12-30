//! Length and pitch for recordings that are not one sung line: chords and whole
//! mixes, drums. Each method moves the recording along one map from output to
//! source samples, so length follows the map and pitch is set apart from it: the
//! recording is stretched along the map by the pitch ratio as well and then read
//! back faster or slower (`crate::stretch` keeps the method for a sung line).
//!
//! Any stretch of the output can be made on its own and is bit for bit that
//! stretch of the whole, so the part under the playhead can be heard first.

pub mod drums;
pub mod kind;
pub mod onsets;
pub mod resample;
pub mod split;
pub mod vocoder;
pub mod wsola;

use crate::math::{pow, round};
use std::borrow::Cow;

/// Both channels, apart.
pub type Pair = [Vec<f32>; 2];

/// A stretch of a signal that begins at sample `start`; silent everywhere else.
pub struct Span<'a> {
    start: i64,
    left: Cow<'a, [f32]>,
    right: Cow<'a, [f32]>,
}

impl<'a> Span<'a> {
    pub fn whole(x: &'a Pair) -> Span<'a> {
        Span { start: 0, left: Cow::Borrowed(&x[0]), right: Cow::Borrowed(&x[1]) }
    }

    pub fn owned(start: i64, x: Pair) -> Span<'static> {
        let [l, r] = x;
        Span { start, left: Cow::Owned(l), right: Cow::Owned(r) }
    }

    #[inline]
    pub fn get(&self, at: i64) -> (f32, f32) {
        let i = at - self.start;
        if i < 0 || i >= self.left.len() as i64 {
            return (0.0, 0.0);
        }
        (self.left[i as usize], self.right[i as usize])
    }

    /// Samples `from..from + count` of the signal.
    pub fn take(&self, from: usize, count: usize) -> Pair {
        let mut out = [vec![0.0f32; count], vec![0.0f32; count]];
        for i in 0..count {
            (out[0][i], out[1][i]) = self.get((from + i) as i64);
        }
        out
    }
}

/// Joined straight pieces from output positions to source positions, both rising.
#[derive(Clone, Debug)]
pub struct Map {
    points: Vec<(f64, f64)>,
}

impl Map {
    /// `points` are (output, source) pairs in rising order, at least two.
    pub fn new(points: Vec<(f64, f64)>) -> Map {
        debug_assert!(points.len() >= 2);
        Map { points }
    }

    pub fn points(&self) -> &[(f64, f64)] {
        &self.points
    }

    fn along(&self, x: f64, pick: impl Fn(&(f64, f64)) -> (f64, f64)) -> f64 {
        let n = self.points.len();
        let i = self.points.partition_point(|p| pick(p).0 <= x).clamp(1, n - 1);
        let ((a, fa), (b, fb)) = (pick(&self.points[i - 1]), pick(&self.points[i]));
        let x = x.clamp(pick(&self.points[0]).0, pick(&self.points[n - 1]).0);
        if b > a { fa + (x - a) * (fb - fa) / (b - a) } else { fa }
    }

    /// The source position heard at output sample `t`.
    pub fn at(&self, t: f64) -> f64 {
        self.along(t, |p| (p.0, p.1))
    }

    /// Where source position `s` is heard.
    pub fn inverse(&self, s: f64) -> f64 {
        self.along(s, |p| (p.1, p.0))
    }

    pub fn length(&self) -> usize {
        round(self.points[self.points.len() - 1].0) as usize
    }

    /// Whether every sample stays where it is.
    pub fn still(&self) -> bool {
        self.points.iter().all(|p| (p.0 - p.1).abs() < 1e-9)
    }

    /// The same map with its pieces straight at slope one around each hit, up to
    /// `hold` samples each side, so an attack is laid down as it was recorded.
    pub fn held(&self, hits: &[usize], hold: f64) -> Map {
        let (len, n) = *self.points.last().unwrap_or(&(0.0, 0.0));
        let mut fixed: Vec<(f64, f64, bool)> = vec![(0.0, 0.0, false)];
        let hits: Vec<f64> = hits.iter().map(|&h| h as f64).filter(|&h| h > 0.0 && h < n).collect();
        for (i, &o) in hits.iter().enumerate() {
            let previous = if i > 0 { hits[i - 1] } else { 0.0 };
            let next = hits.get(i + 1).copied().unwrap_or(n);
            let t = self.inverse(o);
            let rate = ((self.inverse(o + 480.0) - self.inverse(o - 480.0)) / 960.0).min(1.0);
            let back = hold.min(0.4 * (o - previous) * rate);
            let ahead = hold.min(0.4 * (next - o) * rate);
            let last = fixed[fixed.len() - 1];
            if t - back > last.0 + 1.0 && o - back > last.1 + 1.0 {
                fixed.push((t - back, o - back, false));
            }
            let last = fixed[fixed.len() - 1];
            if t + ahead > last.0 + 1.0 && o + ahead > last.1 + 1.0 {
                // The piece that ends here holds the hit.
                fixed.push((t + ahead, o + ahead, true));
            }
        }
        let last = fixed[fixed.len() - 1];
        if len > last.0 + 1.0 && n > last.1 + 1.0 {
            fixed.push((len, n, false));
        } else if let Some(end) = fixed.last_mut() {
            (end.0, end.1) = (len, n);
        }
        // Between the hits the pieces keep the shape the map had there.
        let mut points = vec![(0.0, 0.0)];
        for pair in fixed.windows(2) {
            let ((ta, sa, _), (tb, sb, hit)) = (pair[0], pair[1]);
            if !hit {
                let (from, to) = (self.at(ta), self.at(tb));
                let inside = self.points.partition_point(|p| p.0 <= ta);
                for &(t, s) in self.points[inside..].iter().take_while(|p| p.0 < tb) {
                    if to > from {
                        points.push((t, sa + (s - from) * (sb - sa) / (to - from)));
                    }
                }
            }
            points.push((tb, sb));
        }
        if points.len() < 2 {
            points.push((len, n));
        }
        Map::new(points)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    /// Chords and mixes: what rings and what hits are moved apart.
    Split,
    /// Everything through the phase-locked vocoder.
    Smooth,
    /// Everything by waveform match, as beat lock does.
    Crisp,
    Drums,
}

/// What to make of a recording.
pub struct Plan {
    pub method: Method,
    /// Output samples to source samples.
    pub map: Map,
    /// Semitones up over the output, as (output sample, semitones) in rising
    /// order; level beyond the ends. Empty for no change.
    pub pitch: Vec<(f64, f64)>,
}

/// The semitones of `curve` at output sample `t`.
fn semitones(curve: &[(f64, f64)], t: f64) -> f64 {
    let i = curve.partition_point(|p| p.0 <= t);
    match (i.checked_sub(1).map(|j| curve[j]), curve.get(i)) {
        (Some((a, va)), Some(&(b, vb))) => va + (t - a) / (b - a) * (vb - va),
        (Some((_, v)), None) | (None, Some(&(_, v))) => v,
        (None, None) => 0.0,
    }
}

/// How far the stretched signal has been read at output sample `t`.
pub struct Reading {
    /// (output sample, position in the stretched signal)
    at: Map,
}

impl Reading {
    pub fn new(curve: &[(f64, f64)], len: usize) -> Option<Reading> {
        if curve.iter().all(|p| p.1.abs() < 1e-9) {
            return None;
        }
        let step = if curve.iter().all(|p| (p.1 - curve[0].1).abs() < 1e-9) { len.max(1) } else { 240 };
        let mut points = vec![(0.0, 0.0)];
        let mut read = 0.0;
        let mut t = 0usize;
        while t < len {
            let next = (t + step).min(len);
            read += (next - t) as f64 * pow(2.0, semitones(curve, 0.5 * (t + next) as f64) / 12.0);
            points.push((next as f64, read));
            t = next;
        }
        if points.len() < 2 {
            points.push((1.0, 1.0));
        }
        Some(Reading { at: Map::new(points) })
    }

    pub fn position(&self, t: f64) -> f64 {
        self.at.at(t)
    }

    pub fn length(&self) -> usize {
        round(self.at.points[self.at.points.len() - 1].1) as usize
    }

    /// The map of the stretched signal back to the source: `map` read at the
    /// pitch of each moment.
    pub fn stretched(&self, map: &Map) -> Map {
        let mut outputs: Vec<f64> = self.at.points.iter().map(|p| p.0).chain(map.points().iter().map(|p| p.0)).collect();
        outputs.sort_by(f64::total_cmp);
        outputs.dedup_by(|a, b| (*a - *b).abs() < 0.5);
        let mut points: Vec<(f64, f64)> = outputs.iter().map(|&t| (self.position(t), map.at(t))).collect();
        points[0] = (0.0, 0.0);
        if let Some(end) = points.last_mut() {
            *end = (self.length() as f64, map.points()[map.points().len() - 1].1);
        }
        Map::new(points)
    }
}

/// Where a vocoder starts again from the recording, as frame numbers: about every
/// four seconds, at a hit, so that part of a long result can be made without the
/// whole before it.
fn resets(hits: &[f64], len: usize, size: usize, hop: usize) -> Vec<usize> {
    const APART: f64 = 4.0 * 48000.0;
    let mut out = vec![0usize];
    let mut last = 0.0;
    while last + APART < len as f64 {
        let i = hits.partition_point(|&h| h < last + APART);
        let Some(&h) = hits.get(i) else { break };
        let frame = crate::math::ceil((h - size as f64 / 4.0).max(0.0) / hop as f64) as usize;
        out.push(frame);
        last = (frame * hop) as f64;
    }
    out
}

/// What is worked out once per recording and reused while it is edited.
#[derive(Default)]
pub struct Heard {
    pub hits: Option<Vec<usize>>,
    pub drum_hits: Option<Vec<usize>>,
    pub split: Option<split::Split>,
    pub drum_split: Option<split::Split>,
}

impl Heard {
    pub fn hits(&mut self, x: &Pair) -> &[usize] {
        self.hits.get_or_insert_with(|| onsets::transients(&x[0], &x[1]))
    }

    pub fn drum_hits(&mut self, x: &Pair) -> &[usize] {
        self.drum_hits.get_or_insert_with(|| onsets::find(&x[0], &x[1]))
    }
}

const SPLIT: split::Settings = split::Settings { span: 31, margin: 1.6 };

/// The recording `x` moved along `map` with a phase-locked vocoder, output
/// samples `from..to`.
fn locked(x: &Span, map: &Map, hits: &[usize], size: usize, hop: usize, from: usize, to: usize) -> Pair {
    let len = map.length();
    let marks: Vec<f64> = hits.iter().map(|&h| map.inverse(h as f64)).collect();
    let held = map.held(hits, size as f64 / 2.0);
    let settings = vocoder::Settings { size, hop };
    vocoder::stretch(x, &held, len, &marks, &resets(&marks, len, size, hop), &settings, from, to)
}

/// Samples `from..to` of the recording with the plan applied.
pub fn render(x: &Pair, heard: &mut Heard, plan: &Plan, from: usize, to: usize) -> Pair {
    let n = x[0].len();
    let len = plan.map.length();
    let to = to.min(len);
    let from = from.min(to);
    let reading = Reading::new(&plan.pitch, len);
    if reading.is_none() && plan.map.still() && len == n {
        return Span::whole(x).take(from, to - from);
    }
    // The stretched signal the pitch is read from, and the stretch of it needed.
    let (map, a, b) = match &reading {
        None => (plan.map.clone(), from, to),
        Some(r) => {
            let map = r.stretched(&plan.map);
            let a = (r.position(from as f64) - resample::REACH as f64).max(0.0) as usize;
            let b = (r.position(to as f64) + resample::REACH as f64 + 2.0) as usize;
            (map.clone(), a.min(map.length()), b.min(map.length()))
        }
    };
    let corners: Vec<usize> = map.points().iter().map(|p| round(p.1) as usize).collect();
    let made = match plan.method {
        Method::Smooth => {
            let hits = heard.hits(x).to_vec();
            locked(&Span::whole(x), &map, &hits, 4096, 512, a, b)
        }
        Method::Crisp => wsola::stretch(x, &map, map.length(), &corners, a, b).take(a, b - a),
        Method::Drums => drums::stretch(x, heard, &map, a, b),
        Method::Split => {
            let hits = heard.hits(x).to_vec();
            let parts = heard.split.get_or_insert_with(|| split::split(&Span::whole(x), n, &SPLIT, 0, n));
            locked(&parts.ringing, &map, &hits, 8192, 1024, a, b)
        }
    };
    let mut out = match &reading {
        None => made,
        Some(r) => {
            let source = Span::owned(a as i64, made);
            resample::read(&source, r, from, to)
        }
    };
    if plan.method == Method::Split {
        // What hits keeps its pitch: it is only moved in time.
        let parts = heard.split.get_or_insert_with(|| split::split(&Span::whole(x), n, &SPLIT, 0, n));
        let hitting = parts.hitting.take(0, n);
        let moved = if plan.map.still() && len == n {
            Span::whole(&hitting).take(from, to - from)
        } else {
            let corners: Vec<usize> = plan.map.points().iter().map(|p| round(p.1) as usize).collect();
            wsola::stretch(&hitting, &plan.map, len, &corners, from, to).take(from, to - from)
        };
        for c in 0..2 {
            for (v, m) in out[c].iter_mut().zip(&moved[c]) {
                *v += m;
            }
        }
    }
    out
}
