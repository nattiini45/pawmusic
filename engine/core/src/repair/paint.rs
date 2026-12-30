//! Painting on the spectrum: remove, lower, fill or copy over an area of time and
//! frequency. A fill predicts each frequency from the sound before and after the
//! area with an all-pole model of that frequency's own history (M. Lagrange, S.
//! Marchand and J.-B. Rault, "Long interpolation of audio signals using linear
//! prediction in sinusoidal modeling", JAES 53(10), 2005) and sets its level
//! from both sides. It uses no learned or reshaped dictionary. Samples outside
//! the area's own stretch of time are returned exactly as they were.

use super::spectrum::Stft;
use super::{Audio, Mark, Params, Repair, Report, RATE};
use crate::json::Value;
use crate::math::{atan2_turns, cos, db_to_lin, exp, sin, sqrt, PI};
use crate::tool::Control;

pub const CONTROLS: &[Control] = &[
    Control::choice("mode", "Do", &["fill", "remove", "lower", "copy"], 0, "Fill from around the area, remove it, turn it down, or copy the sound from another moment."),
    Control::linear("amount_db", "Lower by", "dB", 0.0, 60.0, 12.0, 0.5, "How far 'lower' turns the area down."),
    Control::linear("from_s", "Copy from", "s", 0.0, 36000.0, 0.0, 0.001, "Where 'copy' takes its sound: the moment that replaces the start of the area."),
    Control::linear("fine", "Detail", "", 0.0, 2.0, 1.0, 1.0, "0 is sharper in time, 2 sharper in pitch."),
];

pub const REPAIR: Repair = Repair {
    kind: "paint",
    label: "Paint out",
    help: "Takes a sound out of an area of the spectrum, or rebuilds the area from around it.",
    controls: CONTROLS,
    lists: &["regions"],
    reference: false,
    find,
    run,
};

enum Shape {
    Rect { lo: f64, hi: f64 },
    Lasso(Vec<(f64, f64)>),
    Brush { path: Vec<(f64, f64)>, wide_s: f64, wide_hz: f64 },
}

struct Region {
    t0: f64,
    t1: f64,
    shape: Shape,
    overtones: usize,
}

fn points(v: &Value) -> Option<Vec<(f64, f64)>> {
    v.arr()
        .iter()
        .map(|p| {
            let (t, f) = (p.arr().first()?.num()?, p.arr().get(1)?.num()?);
            (t.is_finite() && f.is_finite() && t >= 0.0 && f >= 0.0).then_some((t, f))
        })
        .collect()
}

const SHAPES: &str = "A region is {\"t0\", \"t1\", \"lo_hz\", \"hi_hz\"}, {\"points\": [[s, Hz], …]} or {\"path\": [[s, Hz], …], \"width_s\", \"width_hz\"}, each optionally with \"overtones\".";

fn regions(p: &Params) -> Result<Vec<Region>, String> {
    let list = p.get("regions").arr();
    if list.len() > 500 {
        return Err("One step takes up to 500 regions.".into());
    }
    list.iter()
        .map(|r| {
            let overtones = r.get("overtones").num().unwrap_or(1.0).clamp(1.0, 40.0) as usize;
            let span = |pts: &[(f64, f64)], pad: f64| {
                let lo = pts.iter().map(|p| p.0).fold(f64::MAX, f64::min) - pad;
                let hi = pts.iter().map(|p| p.0).fold(0.0, f64::max) + pad;
                (lo.max(0.0), hi)
            };
            let (t0, t1, shape) = if let Some(pts) = points(r.get("points")).filter(|p| p.len() >= 3) {
                let (a, b) = span(&pts, 0.0);
                (a, b, Shape::Lasso(pts))
            } else if let Some(path) = points(r.get("path")).filter(|p| !p.is_empty()) {
                let wide_s = r.get("width_s").num().unwrap_or(0.05).clamp(0.005, 5.0);
                let wide_hz = r.get("width_hz").num().unwrap_or(200.0).clamp(10.0, 12000.0);
                let (a, b) = span(&path, wide_s / 2.0);
                (a, b, Shape::Brush { path, wide_s, wide_hz })
            } else {
                match (r.get("t0").num(), r.get("t1").num(), r.get("lo_hz").num().unwrap_or(0.0), r.get("hi_hz").num().unwrap_or(24000.0)) {
                    (Some(a), Some(b), lo, hi) if a >= 0.0 && b > a && hi > lo && lo >= 0.0 => (a, b, Shape::Rect { lo, hi }),
                    _ => return Err(SHAPES.to_string()),
                }
            };
            if !(t1 > t0) || t1 - t0 > 60.0 {
                return Err("A region lasts up to 60 seconds.".to_string());
            }
            Ok(Region { t0, t1, shape, overtones })
        })
        .collect()
}

impl Region {
    /// How much the point belongs to the region, 0 to 1, at time `t` and frequency `f`.
    fn weight(&self, t: f64, f: f64, soft_hz: f64) -> f64 {
        (1..=self.overtones)
            .map(|k| {
                let f = f / k as f64;
                let soft = soft_hz / k as f64;
                match &self.shape {
                    Shape::Rect { lo, hi } => {
                        if t < self.t0 || t > self.t1 {
                            0.0
                        } else {
                            (1.0 + (f - lo).min(hi - f) / soft).clamp(0.0, 1.0)
                        }
                    }
                    Shape::Lasso(pts) => {
                        let mut inside = false;
                        for i in 0..pts.len() {
                            let (a, b) = (pts[i], pts[(i + 1) % pts.len()]);
                            if (a.0 > t) != (b.0 > t) && f < a.1 + (b.1 - a.1) * (t - a.0) / (b.0 - a.0) {
                                inside = !inside;
                            }
                        }
                        if inside { 1.0 } else { 0.0 }
                    }
                    Shape::Brush { path, wide_s, wide_hz } => {
                        // Distance to the drawn line, in brush radii.
                        let (rs, rh) = (wide_s / 2.0, wide_hz / 2.0);
                        let near = (0..path.len())
                            .map(|i| {
                                let a = path[i];
                                let b = path[(i + 1).min(path.len() - 1)];
                                let (ax, ay, bx, by) = (a.0 / rs, a.1 / rh, b.0 / rs, b.1 / rh);
                                let (px, py) = (t / rs, f / rh);
                                let (dx, dy) = (bx - ax, by - ay);
                                let len = dx * dx + dy * dy;
                                let along = if len > 0.0 { (((px - ax) * dx + (py - ay) * dy) / len).clamp(0.0, 1.0) } else { 0.0 };
                                let (ex, ey) = (px - ax - along * dx, py - ay - along * dy);
                                ex * ex + ey * ey
                            })
                            .fold(f64::MAX, f64::min);
                        ((1.25 - sqrt(near)) * 2.0).clamp(0.0, 1.0)
                    }
                }
            })
            .fold(0.0, f64::max)
    }
}

/// Burg's all-pole model of a sequence of complex numbers.
fn burg(x: &[(f64, f64)], order: usize) -> Vec<(f64, f64)> {
    let n = x.len();
    let order = order.min(n / 2);
    let mut a = vec![(1.0, 0.0)];
    let mut f = x.to_vec();
    let mut b = x.to_vec();
    for m in 0..order {
        let (mut re, mut im, mut den) = (0.0, 0.0, 0.0);
        for i in m + 1..n {
            let (fi, bi) = (f[i], b[i - 1]);
            re += fi.0 * bi.0 + fi.1 * bi.1;
            im += fi.1 * bi.0 - fi.0 * bi.1;
            den += fi.0 * fi.0 + fi.1 * fi.1 + bi.0 * bi.0 + bi.1 * bi.1;
        }
        if den < 1e-24 {
            break;
        }
        let k = (-2.0 * re / den, -2.0 * im / den);
        let prev = a.clone();
        a.push((0.0, 0.0));
        for i in 1..=m + 1 {
            let other = if m + 1 - i < prev.len() { prev[m + 1 - i] } else { (0.0, 0.0) };
            let mine = if i < prev.len() { prev[i] } else { (0.0, 0.0) };
            a[i] = (mine.0 + k.0 * other.0 + k.1 * other.1, mine.1 + k.1 * other.0 - k.0 * other.1);
        }
        for i in (m + 1..n).rev() {
            let (fi, bi) = (f[i], b[i - 1]);
            f[i] = (fi.0 + k.0 * bi.0 - k.1 * bi.1, fi.1 + k.0 * bi.1 + k.1 * bi.0);
            b[i] = (bi.0 + k.0 * fi.0 + k.1 * fi.1, bi.1 + k.0 * fi.1 - k.1 * fi.0);
        }
    }
    a
}

fn extend(past: &[(f64, f64)], count: usize) -> Vec<(f64, f64)> {
    if past.is_empty() {
        return vec![(0.0, 0.0); count];
    }
    let a = burg(past, 16);
    let mut run = past.to_vec();
    for _ in 0..count {
        let (mut re, mut im) = (0.0, 0.0);
        for k in 1..a.len() {
            let v = run[run.len() - k];
            re -= a[k].0 * v.0 - a[k].1 * v.1;
            im -= a[k].0 * v.1 + a[k].1 * v.0;
        }
        run.push((re, im));
    }
    run.split_off(past.len())
}

fn typical(x: &[(f64, f64)]) -> f64 {
    let mut v: Vec<f64> = x.iter().map(|c| sqrt(c.0 * c.0 + c.1 * c.1)).collect();
    v.sort_by(|a, b| a.total_cmp(b));
    // The middle, leaning to the upper side so noise keeps its weight.
    v.get(v.len() * 3 / 5).copied().unwrap_or(0.0)
}

fn apply(x: &mut [f32], region: &Region, p: &Params) {
    let fine = p.num("fine") as usize;
    let size = [1024, 2048, 4096][fine.min(2)];
    let stft = Stft::new(size, size / 8);
    let len = x.len();
    let (from, to) = ((region.t0 * RATE) as usize, ((region.t1 * RATE) as usize).min(len));
    if from >= to {
        return;
    }
    let mode = p.choice("mode");
    let context = 40;
    let frames = stft.frames(len);
    // Frames whose window reaches into the area by more than an eighth.
    let first = (0..frames).find(|&k| stft.start(k) + (size - size / 8) as isize > from as isize).unwrap_or(0);
    let last = (first..frames).take_while(|&k| stft.start(k) + ((size / 8) as isize) < to as isize).last().unwrap_or(first);
    let bins = stft.bins();
    let hz = RATE / size as f64;
    let lo_frame = first.saturating_sub(context);
    let hi_frame = (last + context + 1).min(frames);
    let (mut re, mut im) = (vec![0.0f32; size], vec![0.0f32; size]);
    let mut spectra: Vec<Vec<(f64, f64)>> = Vec::with_capacity(hi_frame - lo_frame);
    for k in lo_frame..hi_frame {
        stft.analyze(x, k, &mut re, &mut im);
        spectra.push((0..bins).map(|b| (re[b] as f64, im[b] as f64)).collect());
    }
    let count = last + 1 - first;
    // Only whole frames count as surroundings.
    let whole = |k: usize| stft.start(k) >= 0 && stft.start(k) as usize + size <= len;
    let mut new: Vec<Vec<(f64, f64)>> = (first..=last).map(|k| spectra[k - lo_frame].clone()).collect();
    let weight = |k: usize, b: usize| {
        // A frame counts as inside when its middle is, so edges are not smeared inwards.
        let t = (stft.centre(k).max(0) as f64 / RATE).clamp(region.t0, region.t1);
        region.weight(t, b as f64 * hz, 2.0 * hz)
    };
    for b in 0..bins {
        let masks: Vec<f64> = (first..=last).map(|k| weight(k, b)).collect();
        if masks.iter().all(|&m| m <= 0.0) {
            continue;
        }
        match mode {
            "remove" => {
                for (cell, m) in new.iter_mut().zip(&masks) {
                    cell[b] = (cell[b].0 * (1.0 - m), cell[b].1 * (1.0 - m));
                }
            }
            "lower" => {
                let g = db_to_lin(-p.num("amount_db"));
                for (cell, m) in new.iter_mut().zip(&masks) {
                    let g = 1.0 + (g - 1.0) * m;
                    cell[b] = (cell[b].0 * g, cell[b].1 * g);
                }
            }
            "copy" => {
                let shift = ((p.num("from_s") - region.t0) * RATE / stft.hop as f64).round() as isize;
                let mut source = vec![0.0f32; size];
                let mut other = vec![0.0f32; size];
                for (i, (cell, m)) in new.iter_mut().zip(&masks).enumerate() {
                    let k = (first + i) as isize + shift;
                    if *m > 0.0 && k >= 0 && (k as usize) < frames {
                        stft.analyze(x, k as usize, &mut source, &mut other);
                        cell[b] = (cell[b].0 * (1.0 - m) + source[b] as f64 * m, cell[b].1 * (1.0 - m) + other[b] as f64 * m);
                    }
                }
            }
            _ => {
                let before: Vec<(f64, f64)> = (lo_frame..first).filter(|&k| whole(k)).map(|k| spectra[k - lo_frame][b]).collect();
                let mut after: Vec<(f64, f64)> = (last + 1..hi_frame).filter(|&k| whole(k)).map(|k| spectra[k - lo_frame][b]).collect();
                after.reverse();
                let forward = extend(&before, count);
                let mut back = extend(&after, count);
                back.reverse();
                let (level_in, level_out) = (typical(&before), typical(&after));
                let (level_in, level_out) = match (before.is_empty(), after.is_empty()) {
                    (true, _) => (level_out, level_out),
                    (_, true) => (level_in, level_in),
                    _ => (level_in, level_out),
                };
                for i in 0..count {
                    let m = masks[i];
                    if m <= 0.0 {
                        continue;
                    }
                    let along = (i + 1) as f64 / (count + 1) as f64;
                    let mix = match (before.is_empty(), after.is_empty()) {
                        (true, _) => 0.0,
                        (_, true) => 1.0,
                        _ => 0.5 + 0.5 * cos(PI * along),
                    };
                    let v = (mix * forward[i].0 + (1.0 - mix) * back[i].0, mix * forward[i].1 + (1.0 - mix) * back[i].1);
                    let level = exp((1.0 - along) * libm::log(level_in + 1e-12) + along * libm::log(level_out + 1e-12));
                    let angle = 2.0 * PI * atan2_turns(v.1, v.0);
                    let filled = (level * cos(angle), level * sin(angle));
                    let cell = &mut new[i][b];
                    *cell = (cell.0 * (1.0 - m) + filled.0 * m, cell.1 * (1.0 - m) + filled.1 * m);
                }
            }
        }
    }
    // Resynthesize the neighbourhood and take it over only around the area.
    let span_from = stft.start(first).max(0) as usize;
    let span_to = ((stft.start(last) + size as isize).max(0) as usize).min(len);
    let mut out = vec![0.0f32; len];
    let reach = size / stft.hop;
    for k in first.saturating_sub(reach)..(last + reach + 1).min(frames) {
        if (first..=last).contains(&k) {
            for b in 0..bins {
                re[b] = new[k - first][b].0 as f32;
                im[b] = new[k - first][b].1 as f32;
            }
        } else {
            stft.analyze(x, k, &mut re, &mut im);
        }
        stft.add(&mut re, &mut im, k, &mut out);
    }
    let ramp = (size / 4).min(from).max(1);
    for i in span_from..span_to {
        let w = if i < from {
            (i as f64 - (from - ramp) as f64) / ramp as f64
        } else if i >= to {
            1.0 - (i - to) as f64 / (size / 4) as f64
        } else {
            1.0
        };
        let w = w.clamp(0.0, 1.0);
        if w > 0.0 {
            x[i] = (x[i] as f64 + w * (out[i] as f64 - x[i] as f64)) as f32;
        }
    }
}

fn marks(list: &[Region], frames: usize) -> Vec<Mark> {
    list.iter()
        .map(|r| Mark { a: ((r.t0 * RATE) as usize).min(frames), b: ((r.t1 * RATE) as usize).min(frames), strength: 1.0, channels: 3 })
        .collect()
}

fn find(audio: &Audio, p: &Params) -> Result<Report, String> {
    Ok(Report { marks: marks(&regions(p)?, audio.frames()), info: Vec::new() })
}

fn run(audio: &mut Audio, p: &Params) -> Result<Report, String> {
    let list = regions(p)?;
    for region in &list {
        for c in 0..audio.work() {
            apply(&mut audio.ch[c], region, p);
        }
    }
    Ok(Report { marks: marks(&list, audio.frames()), info: Vec::new() })
}
