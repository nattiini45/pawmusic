//! Clipped peaks, rebuilt from the sound around them by looking for the
//! sparsest spectrum that agrees with every sample that survived and stays at or
//! beyond the clip level where it did not (S. Kitić, N. Bertin and R. Gribonval,
//! "Sparsity and cosparsity for audio declipping: a flexible non-convex
//! approach", LVA/ICA 2015; the fixed Fourier frame, no learned dictionary).
//! Samples below the clip level are returned exactly as they were.

use super::{Audio, Mark, Params, Repair, Report};
use crate::json::{n, Value};
use crate::math::{cos, db_to_lin, lin_to_db, PI};
use crate::tool::Control;
use crate::tools::multiband::crossover::fft::Fft;

pub const CONTROLS: &[Control] = &[
    Control::linear("threshold_db", "Clip level", "dB", -40.0, 0.0, 0.0, 0.01, "Everything at or above this counts as clipped. 0 finds the flat tops itself, each side on its own."),
    Control::linear("strength", "Strength", "", 0.0, 1.0, 1.0, 0.01, "How much of the rebuilt peak to use."),
    Control::linear("headroom_db", "Make room", "dB", -24.0, 0.0, 0.0, 0.1, "Turn the whole copy down so the rebuilt peaks stay below full scale."),
];

pub const REPAIR: Repair = Repair {
    kind: "declip",
    label: "Clipped peaks",
    help: "Rebuilds flattened peaks and leaves every other sample as it was.",
    controls: CONTROLS,
    lists: &["skip", "only"],
    reference: false,
    find,
    run,
};

const SIZE: usize = 2048;
const HOP: usize = SIZE / 4;
/// Twice the frame, so the spectrum can be twice as fine as the frame.
const BINS: usize = 2 * SIZE;
const ROUNDS: usize = 120;

/// The clip level of each side, or none where nothing is flat.
fn levels(x: &[f32], set_db: f64) -> (Option<f32>, Option<f32>) {
    if set_db < 0.0 {
        let level = db_to_lin(set_db) as f32;
        return (Some(level), Some(level));
    }
    let side = |sign: f32| -> Option<f32> {
        let top = x.iter().map(|&v| v * sign).fold(0.0f32, f32::max);
        if top < 0.01 {
            return None;
        }
        // Within one step of a 16 bit recording.
        let close = (top * 2e-4).max(1.2 / 32768.0);
        let (mut at_top, mut below, mut runs, mut run) = (0usize, 0usize, 0usize, 0usize);
        for &v in x {
            let v = v * sign;
            if v >= top - close {
                at_top += 1;
                run += 1;
                if run == 3 {
                    runs += 1;
                }
            } else {
                run = 0;
                if v >= top - 3.0 * close {
                    below += 1;
                }
            }
        }
        // Flat tops pile up in one place; a rounded peak does not.
        (runs >= 3 && at_top > 3 * below + 8).then_some(top - close)
    };
    (side(1.0), side(-1.0))
}

/// -1, 0 or 1 for every sample: clipped below, sound, clipped above.
fn sides(x: &[f32], levels: (Option<f32>, Option<f32>)) -> Vec<i8> {
    x.iter()
        .map(|&v| {
            if levels.0.is_some_and(|t| v >= t) {
                1
            } else if levels.1.is_some_and(|t| -v >= t) {
                -1
            } else {
                0
            }
        })
        .collect()
}

/// Half a spectrum of a real signal: bins 0 to `HALF`, the rest mirrors them.
const HALF: usize = BINS / 2;

struct Solver {
    fft: Fft,
    /// cos and sin of every bin's turn, to unpack a real signal from a complex
    /// transform of half the length.
    turn: Vec<(f32, f32)>,
    /// The half-length complex signal the transform works on.
    z: [Vec<f32>; 2],
    /// The spectrum last made.
    re: Vec<f32>,
    im: Vec<f32>,
    dual: [Vec<f32>; 2],
    keep: [Vec<f32>; 2],
    /// The spectrum of the current estimate.
    now: [Vec<f32>; 2],
    power: Vec<f32>,
    /// A copy of the powers to find the smallest one that is kept.
    ranked: Vec<f32>,
}

/// Sum over the whole spectrum from its half.
fn whole(term: impl Fn(usize) -> f32) -> f32 {
    let mut middle = 0.0;
    for k in 1..HALF {
        middle += term(k);
    }
    term(0) + 2.0 * middle + term(HALF)
}

impl Solver {
    fn new() -> Solver {
        let z = |len: usize| vec![0.0f32; len];
        let turn = (0..=HALF)
            .map(|k| {
                let a = 2.0 * PI * k as f64 / BINS as f64;
                (cos(a) as f32, crate::math::sin(a) as f32)
            })
            .collect();
        Solver {
            fft: Fft::new(HALF),
            turn,
            z: [z(HALF), z(HALF)],
            re: z(HALF + 1),
            im: z(HALF + 1),
            dual: [z(HALF + 1), z(HALF + 1)],
            keep: [z(HALF + 1), z(HALF + 1)],
            now: [z(HALF + 1), z(HALF + 1)],
            power: z(HALF + 1),
            ranked: z(HALF + 1),
        }
    }

    /// The tight frame: `spectrum(x)` then `signal()` of it gives `x` back.
    fn spectrum(&mut self, x: &[f32]) {
        let scale = 1.0 / (crate::math::sqrt(BINS as f64) as f32);
        let [zr, zi] = &mut self.z;
        zr.iter_mut().for_each(|v| *v = 0.0);
        zi.iter_mut().for_each(|v| *v = 0.0);
        for ((r, i), pair) in zr.iter_mut().zip(zi.iter_mut()).zip(x.chunks_exact(2)) {
            *r = pair[0] * scale;
            *i = pair[1] * scale;
        }
        self.fft.run(zr, zi);
        for k in 0..=HALF {
            let (a, b) = (k % HALF, (HALF - k) % HALF);
            let (er, ei) = (0.5 * (zr[a] + zr[b]), 0.5 * (zi[a] - zi[b]));
            let (or, oi) = (0.5 * (zi[a] + zi[b]), 0.5 * (zr[b] - zr[a]));
            let (c, s) = self.turn[k];
            self.re[k] = er + c * or + s * oi;
            self.im[k] = ei + c * oi - s * or;
        }
    }

    /// The samples of the half spectrum in `re` and `im`, scaled back, into `z`.
    fn signal(&mut self) {
        let [zr, zi] = &mut self.z;
        for k in 0..HALF {
            let m = HALF - k;
            let (er, ei) = (0.5 * (self.re[k] + self.re[m]), 0.5 * (self.im[k] - self.im[m]));
            let (dr, di) = (0.5 * (self.re[k] - self.re[m]), 0.5 * (self.im[k] + self.im[m]));
            let (c, s) = self.turn[k];
            zr[k] = er - (dr * s + di * c);
            zi[k] = ei + (dr * c - di * s);
        }
        self.fft.back(zr, zi);
    }

    /// Fill in a windowed frame `y`. `clipped` says which samples are missing and
    /// `level` what each of them was at least.
    fn solve(&mut self, y: &[f32], clipped: &[i8], level: &[f32], out: &mut [f32]) {
        out.copy_from_slice(y);
        for d in &mut self.dual {
            d.iter_mut().for_each(|v| *v = 0.0);
        }
        self.spectrum(y);
        let size = whole(|k| self.re[k] * self.re[k] + self.im[k] * self.im[k]);
        let done = 1e-6 * size;
        let mut count = 2;
        self.now[0].copy_from_slice(&self.re);
        self.now[1].copy_from_slice(&self.im);
        for _ in 0..ROUNDS {
            // Keep only the largest `count` pairs of the spectrum plus the running correction.
            for k in 0..=HALF {
                self.re[k] = self.now[0][k] + self.dual[0][k];
                self.im[k] = self.now[1][k] + self.dual[1][k];
                self.power[k] = self.re[k] * self.re[k] + self.im[k] * self.im[k];
            }
            self.ranked.copy_from_slice(&self.power);
            let last = count.min(HALF);
            let least = *self.ranked.select_nth_unstable_by(HALF + 1 - last, f32::total_cmp).1;
            for k in 0..=HALF {
                let kept = self.power[k] >= least;
                self.keep[0][k] = if kept { self.re[k] } else { 0.0 };
                self.keep[1][k] = if kept { self.im[k] } else { 0.0 };
            }
            // Back to samples, then make them agree with what was recorded.
            for k in 0..=HALF {
                self.re[k] = self.keep[0][k] - self.dual[0][k];
                self.im[k] = self.keep[1][k] - self.dual[1][k];
            }
            self.signal();
            let back = crate::math::sqrt(BINS as f64) as f32;
            for i in 0..SIZE {
                let v = self.z[i & 1][i / 2] * back;
                out[i] = match clipped[i] {
                    1 => v.max(level[i]),
                    -1 => v.min(-level[i]),
                    _ => y[i],
                };
            }
            self.spectrum(out);
            self.now[0].copy_from_slice(&self.re);
            self.now[1].copy_from_slice(&self.im);
            let left = whole(|k| {
                let (a, b) = (self.re[k] - self.keep[0][k], self.im[k] - self.keep[1][k]);
                a * a + b * b
            });
            for k in 0..=HALF {
                self.dual[0][k] += self.re[k] - self.keep[0][k];
                self.dual[1][k] += self.im[k] - self.keep[1][k];
            }
            if left <= done {
                break;
            }
            count += 2;
        }
    }
}

/// Clear the clipped runs the person didn't choose.
fn keep_chosen(mask: &mut [i8], chosen: &impl Fn(usize, usize) -> bool) {
    for m in marks(mask, 3) {
        if !chosen(m.a, m.b) {
            mask[m.a..m.b].iter_mut().for_each(|v| *v = 0);
        }
    }
}

fn channel(x: &mut [f32], levels: (Option<f32>, Option<f32>), strength: f32, chosen: &impl Fn(usize, usize) -> bool) -> usize {
    let len = x.len();
    let mut mask = sides(x, levels);
    keep_chosen(&mut mask, chosen);
    let total = mask.iter().filter(|&&m| m != 0).count();
    if total == 0 {
        return 0;
    }
    let window: Vec<f32> = (0..SIZE).map(|i| (0.5 - 0.5 * cos(2.0 * PI * i as f64 / SIZE as f64)) as f32).collect();
    let mut sum = vec![0.0f32; len];
    let mut weight = vec![0.0f32; len];
    let mut solver = Solver::new();
    let (mut y, mut level, mut clipped, mut out) = (vec![0.0f32; SIZE], vec![0.0f32; SIZE], vec![0i8; SIZE], vec![0.0f32; SIZE]);
    let mut start = -(SIZE as isize - HOP as isize);
    while start < len as isize {
        let range = |i: usize| {
            let at = start + i as isize;
            (at >= 0 && at < len as isize).then_some(at as usize)
        };
        if (0..SIZE).any(|i| range(i).is_some_and(|at| mask[at] != 0)) {
            for i in 0..SIZE {
                let at = range(i);
                let v = at.map_or(0.0, |a| x[a]);
                clipped[i] = at.map_or(0, |a| mask[a]);
                y[i] = v * window[i];
                level[i] = v.abs() * window[i];
            }
            solver.solve(&y, &clipped, &level, &mut out);
            for i in 0..SIZE {
                if let Some(at) = range(i) {
                    sum[at] += out[i];
                    weight[at] += window[i];
                }
            }
        }
        start += HOP as isize;
    }
    for i in 0..len {
        if mask[i] != 0 && weight[i] > 1e-6 {
            let rebuilt = sum[i] / weight[i];
            // Never inside the clip level, and never wildly beyond it.
            let magnitude = (rebuilt * mask[i] as f32).clamp(x[i].abs(), 4.0 * x[i].abs());
            x[i] += strength * (magnitude * mask[i] as f32 - x[i]);
        }
    }
    total
}

fn marks(mask: &[i8], channel: u8) -> Vec<Mark> {
    let mut out: Vec<Mark> = Vec::new();
    for (i, &m) in mask.iter().enumerate() {
        if m == 0 {
            continue;
        }
        match out.last_mut() {
            Some(last) if i <= last.b + 48 => {
                last.b = i + 1;
                last.strength += 1.0;
            }
            _ => out.push(Mark { a: i, b: i + 1, strength: 1.0, channels: channel }),
        }
    }
    out
}

fn info(found: &[(Option<f32>, Option<f32>)], samples: usize) -> Vec<(&'static str, Value)> {
    let db = |v: Option<f32>| v.map_or(Value::Null, |v| n((lin_to_db(v as f64) * 100.0).round() / 100.0));
    let top = |levels: &mut dyn Iterator<Item = f32>| levels.reduce(f32::max);
    vec![
        ("level_up_db", db(top(&mut found.iter().filter_map(|f| f.0)))),
        ("level_down_db", db(top(&mut found.iter().filter_map(|f| f.1)))),
        ("samples", n(samples as f64)),
    ]
}

fn find(audio: &Audio, p: &Params) -> Result<Report, String> {
    let mut all = Vec::new();
    let mut found = Vec::new();
    let mut samples = 0;
    let chosen = p.chosen()?;
    for c in 0..audio.work() {
        let levels = levels(&audio.ch[c], p.num("threshold_db"));
        let mut mask = sides(&audio.ch[c], levels);
        keep_chosen(&mut mask, &chosen);
        samples += mask.iter().filter(|&&m| m != 0).count();
        all.push(marks(&mask, if audio.mono { 3 } else { 1 << c }));
        found.push(levels);
    }
    Ok(Report { marks: super::clicks::joined(&all), info: info(&found, samples) })
}

fn run(audio: &mut Audio, p: &Params) -> Result<Report, String> {
    let mut report = find(audio, p)?;
    let strength = p.num("strength") as f32;
    let chosen = p.chosen()?;
    for c in 0..audio.work() {
        let levels = levels(&audio.ch[c], p.num("threshold_db"));
        channel(&mut audio.ch[c], levels, strength, &chosen);
    }
    let gain = db_to_lin(p.num("headroom_db")) as f32;
    if gain != 1.0 {
        for ch in &mut audio.ch {
            ch.iter_mut().for_each(|v| *v *= gain);
        }
    }
    let peak = audio.ch.iter().flatten().fold(0.0f32, |a, v| a.max(v.abs()));
    report.info.push(("peak_db", n((lin_to_db(peak as f64) * 100.0).round() / 100.0)));
    Ok(report)
}
