//! Waveform-similarity overlap-add (W. Verhelst and M. Roelands, "An
//! overlap-add technique based on waveform similarity (WSOLA)", ICASSP 1993),
//! the method beat lock uses (`Tools/timing.py`): every sound that starts is
//! placed where the map puts it, and what lies between is stretched by frames
//! chosen to continue the waveform.

use super::{onsets, Map, Pair, Span};
use crate::math::{cos, round, sqrt, PI};
use crate::tools::multiband::crossover::fft::Fft;

const FRAME: usize = 2048;
const HOP: usize = 512;
const TOLERANCE: i64 = 600;
const ATTACK: i64 = 960;
const PRE_ROLL: usize = 16;
const MIN_LOOP: usize = 64;
const SIZE: usize = 4096;

/// Where `x` is one channel to search: the average, or the louder channel when
/// the two cancel each other.
fn downmix(x: &Pair) -> Vec<f32> {
    let power = |c: &[f32]| c.iter().map(|&v| v as f64 * v as f64).sum::<f64>();
    let mono: Vec<f32> = x[0].iter().zip(&x[1]).map(|(l, r)| 0.5 * (l + r)).collect();
    let (l, r) = (power(&x[0]), power(&x[1]));
    if power(&mono) < 0.0625 * 0.5 * (l + r) {
        return x[usize::from(r > l)].clone();
    }
    mono
}

struct Search {
    fft: Fft,
    a: Vec<f32>,
    b: Vec<f32>,
    re: Vec<f32>,
    im: Vec<f32>,
}

impl Search {
    fn new() -> Search {
        Search { fft: Fft::new(SIZE), a: vec![0.0; SIZE], b: vec![0.0; SIZE], re: vec![0.0; SIZE], im: vec![0.0; SIZE] }
    }

    /// The offset into `heard` at which `template` fits best: the largest sum of
    /// products, through one transform of both.
    fn best(&mut self, heard: &[f32], template: &[f32]) -> Option<usize> {
        let places = heard.len() + 1 - template.len();
        self.a.fill(0.0);
        self.b.fill(0.0);
        self.a[..heard.len()].copy_from_slice(heard);
        self.b[..template.len()].copy_from_slice(template);
        self.fft.run(&mut self.a, &mut self.b);
        for k in 0..SIZE {
            let m = (SIZE - k) % SIZE;
            let (hr, hi) = (0.5 * (self.a[k] + self.a[m]), 0.5 * (self.b[k] - self.b[m]));
            let (tr, ti) = (0.5 * (self.b[k] + self.b[m]), 0.5 * (self.a[m] - self.a[k]));
            // heard times the conjugate of the template
            self.re[k] = hr * tr + hi * ti;
            self.im[k] = hi * tr - hr * ti;
        }
        self.fft.back(&mut self.re, &mut self.im);
        let scores = &self.re[..places];
        if scores.iter().all(|&s| s == 0.0) {
            return None;
        }
        Some((0..places).fold(0, |best, i| if scores[i] > scores[best] { i } else { best }))
    }
}

fn slice(x: &Pair, from: usize, to: usize) -> Pair {
    [x[0][from..to].to_vec(), x[1][from..to].to_vec()]
}

/// Play a slice as recorded: cut it with a short fade or pad it with silence.
fn fit(seg: &Pair, length: usize) -> Pair {
    let keep = length.min(seg[0].len());
    let mut out = [vec![0.0f32; length], vec![0.0f32; length]];
    for c in 0..2 {
        out[c][..keep].copy_from_slice(&seg[c][..keep]);
        if keep < seg[c].len() {
            let fade = (keep / 4).min(192).max(1);
            for i in 0..fade.min(keep) {
                out[c][keep - fade + i] *= 1.0 - i as f32 / fade as f32;
            }
        }
    }
    out
}

/// Lengthen a short slice by repeating its last period, ending on its own last samples.
fn extend_short(seg: &Pair, length: usize) -> Pair {
    let n = seg[0].len();
    let mono = downmix(seg);
    let window = n / 2;
    let tail = &mono[n - window..];
    let mut best = (16usize, f64::NEG_INFINITY);
    for lag in 16..=n - window {
        let earlier = &mono[n - window - lag..n - lag];
        let (mut dot, mut own) = (0.0f64, 0.0f64);
        for (&a, &b) in tail.iter().zip(earlier) {
            dot += a as f64 * b as f64;
            own += b as f64 * b as f64;
        }
        let score = dot / (sqrt(own) + 1e-12);
        if score > best.1 {
            best = (lag, score);
        }
    }
    let period = best.0;
    let mut out = [vec![0.0f32; length], vec![0.0f32; length]];
    let join = 128.min(n).min(length - n);
    for c in 0..2 {
        out[c][..n].copy_from_slice(&seg[c]);
        for i in n..length {
            out[c][i] = out[c][i - period];
        }
        for i in 0..join {
            let ramp = (i + 1) as f32 / join as f32;
            let at = length - join + i;
            out[c][at] = out[c][at] * (1.0 - ramp) + seg[c][n - join + i] * ramp;
        }
    }
    out
}

/// Shorten a slice by one short crossfade from its head into its tail, where the two agree best.
fn splice(seg: &Pair, length: usize) -> Pair {
    let skip = seg[0].len() - length;
    let join = 128.min(length / 2);
    let mono = downmix(seg);
    let first = (ATTACK as usize).min(length - join);
    let mut best = (first, f64::NEG_INFINITY);
    for at in (first..=length - join).step_by(16) {
        let (mut dot, mut a, mut b) = (0.0f64, 0.0f64, 0.0f64);
        for i in 0..join {
            let (h, t) = (mono[at + i] as f64, mono[at + skip + i] as f64);
            dot += h * t;
            a += h * h;
            b += t * t;
        }
        let score = dot / (sqrt(a) * sqrt(b) + 1e-12);
        if score > best.1 {
            best = (at, score);
        }
    }
    let at = best.0;
    let mut out = [vec![0.0f32; length], vec![0.0f32; length]];
    for c in 0..2 {
        out[c][..at].copy_from_slice(&seg[c][..at]);
        for i in 0..join {
            let ramp = if join > 1 { i as f32 / (join - 1) as f32 } else { 0.0 };
            out[c][at + i] = seg[c][at + i] * (1.0 - ramp) + seg[c][at + skip + i] * ramp;
        }
        out[c][at + join..].copy_from_slice(&seg[c][at + skip + join..]);
    }
    out
}

/// One slice stretched to `length` samples at its own pitch. The first and last
/// frames are copied in place, so neighbouring slices join without a step.
fn one(seg: &Pair, length: usize, search: &mut Search) -> Pair {
    let n = seg[0].len();
    if length == n {
        return seg.clone();
    }
    if length > n && n >= MIN_LOOP && n <= 2 * FRAME {
        return extend_short(seg, length);
    }
    if length >= MIN_LOOP && length < n && length <= 2 * FRAME {
        return splice(seg, length);
    }
    if n < FRAME || length < FRAME {
        return fit(seg, length);
    }
    let mono = downmix(seg);
    let (n_i, frame, hop) = (n as i64, FRAME as i64, HOP as i64);
    let attack = ATTACK.min(n_i - frame).min(length as i64 - frame).max(0);
    let last = length as i64 - frame;
    let window: Vec<f32> = (0..FRAME).map(|i| (0.5 - 0.5 * cos(2.0 * PI * i as f64 / FRAME as f64)) as f32).collect();
    let mut out = [vec![0.0f32; length], vec![0.0f32; length]];
    let mut weight = vec![0.0f32; length];
    let (mut prev_a, mut prev_o) = (0i64, 0i64);
    let mut template = vec![0.0f32; FRAME];
    let mut k = 0i64;
    loop {
        let o = (k * hop).min(last);
        let ideal = if o == last {
            (n_i - frame) as f64
        } else if o <= attack {
            o as f64
        } else {
            attack as f64 + (o - attack) as f64 * (n_i - frame - attack) as f64 / (last - attack).max(1) as f64
        };
        let ideal = round(ideal.max(0.0).min((n_i - frame) as f64)) as i64;
        let a = if k == 0 || o == last || o <= attack {
            ideal
        } else {
            let natural = (prev_a + (o - prev_o)).min(n_i - frame) as usize;
            let lo = (ideal - TOLERANCE).max(0);
            let hi = (ideal + TOLERANCE).min(n_i - frame);
            template.copy_from_slice(&mono[natural..natural + FRAME]);
            if o + frame > last {
                // Where the frame reaches the pinned last one, line up with that too.
                let shared = (o + frame - last) as usize;
                for i in 0..shared {
                    let blend = if shared > 1 { i as f32 / (shared - 1) as f32 } else { 0.0 };
                    let at = FRAME - shared + i;
                    template[at] = template[at] * (1.0 - blend) + mono[n - FRAME + i] * blend;
                }
            }
            for (t, w) in template.iter_mut().zip(&window) {
                *t *= w;
            }
            search.best(&mono[lo as usize..hi as usize + FRAME], &template).map_or(ideal, |i| lo + i as i64)
        };
        for i in 0..FRAME {
            let mut w = window[i];
            if (k == 0 && i < FRAME / 2) || (o == last && i >= FRAME / 2) {
                w = 1.0;
            }
            let t = o as usize + i;
            out[0][t] += seg[0][a as usize + i] * w;
            out[1][t] += seg[1][a as usize + i] * w;
            weight[t] += w;
        }
        if o == last {
            break;
        }
        (prev_a, prev_o) = (a, o);
        k += 1;
    }
    for c in out.iter_mut() {
        for (v, &w) in c.iter_mut().zip(&weight) {
            if w > 1e-9 {
                *v /= w;
            }
        }
    }
    out
}

/// `x` moved along `map` (output to source), output samples `from..to`. `corners`
/// are source positions where the map bends.
pub fn stretch(x: &Pair, map: &Map, len: usize, corners: &[usize], from: usize, to: usize) -> Span<'static> {
    let n = x[0].len();
    let attacks = onsets::transients(&x[0], &x[1]);
    let run_ups: Vec<(usize, usize)> = {
        let mut list: Vec<(usize, usize)> = Vec::new();
        for &a in &attacks {
            let cut = a.saturating_sub(PRE_ROLL);
            match list.last_mut() {
                Some(last) if last.0 == cut => last.1 = a,
                _ => list.push((cut, a)),
            }
        }
        list
    };
    let run_up = |b: usize| run_ups.binary_search_by_key(&b, |r| r.0).ok().map(|i| run_ups[i].1);
    let mut bounds = vec![0usize, n];
    bounds.extend(run_ups.iter().map(|r| r.0));
    // A bend inside an attack is no place to cut: the map already places the attack.
    bounds.extend(corners.iter().copied().filter(|&c| {
        c > 0 && c < n && !attacks.iter().any(|&a| c + PRE_ROLL > a && c <= a + PRE_ROLL)
    }));
    bounds.sort_unstable();
    bounds.dedup();
    let forward = |source: f64| round(map.inverse(source)).max(0.0) as usize;
    let place = |source: usize| forward(source as f64).min(len.saturating_sub(1));
    // A take can open on an attack, which has only the samples before it to give up.
    let mut starts = vec![run_up(0).map_or(0, |a| a.saturating_sub(place(a)))];
    let mut marks = vec![0usize];
    for &b in &bounds[1..] {
        let ahead = run_up(b).map_or(0, |a| a - b);
        let mark = if ahead > 0 { place(b + ahead) as i64 - ahead as i64 } else { forward(b as f64) as i64 };
        let previous = *marks.last().unwrap_or(&0) as i64;
        let placed = mark.max(previous).min(len as i64);
        marks.push(placed as usize);
        // Where the output has no room for all of the run-up, the source gives up as much of it.
        starts.push(b + (ahead as i64).min(placed - mark).max(0) as usize);
    }
    if let Some(m) = marks.last_mut() {
        *m = len;
    }
    let to = to.min(len);
    let from = from.min(to);
    let mut out = [vec![0.0f32; to - from], vec![0.0f32; to - from]];
    let mut search = Search::new();
    for i in 0..bounds.len() - 1 {
        let (s0, s1, d0, d1) = (starts[i], bounds[i + 1], marks[i], marks[i + 1]);
        if d1 <= d0 || d1 <= from || d0 >= to || s1 <= s0 {
            continue;
        }
        let made = one(&slice(x, s0, s1), d1 - d0, &mut search);
        for c in 0..2 {
            let (lo, hi) = (d0.max(from), d1.min(to));
            out[c][lo - from..hi - from].copy_from_slice(&made[c][lo - d0..hi - d0]);
        }
    }
    Span::owned(from as i64, out)
}
