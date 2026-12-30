//! Bleed between microphones: the leaking track's own recording is the
//! reference, the path from it to this microphone is learned as one long filter
//! and the filtered copy is subtracted (B. Widrow and others, "Adaptive noise
//! cancelling: principles and applications", Proc. IEEE 63(12), 1975). The
//! filter is the least squares solution (N. Levinson, 1947), weighted towards
//! the moments where the leak is what is heard, and the bulk delay comes from
//! the phase transform (C. Knapp and G. C. Carter, "The generalized correlation
//! method for estimation of time delay", IEEE Trans. ASSP 24(4), 1976).

use super::spectrum::Stft;
use super::{Audio, Mark, Params, Repair, Report, RATE};
use crate::json::n;
use crate::math::{log10, sqrt};
use crate::tool::Control;
use crate::tools::multiband::crossover::fft::Fft;

pub const CONTROLS: &[Control] = &[
    Control::linear("amount", "Strength", "", 0.0, 1.0, 1.0, 0.01, "How much of the learned leak is taken away."),
    Control::linear("extra", "Extra", "", 0.0, 1.0, 0.0, 0.01, "Also turns down what is left of the leak where it is loud, for a player who moved."),
    Control::linear("path_ms", "Path length", "ms", 5.0, 200.0, 40.0, 1.0, "How long the leak rings on its way to this microphone."),
    Control::linear("search_ms", "Delay search", "ms", 1.0, 500.0, 50.0, 1.0, "How far apart in time the two recordings may be."),
    Control::linear("lo_hz", "From", "Hz", 20.0, 4000.0, 20.0, 1.0, "Leave the leak below this frequency."),
    Control::linear("hi_hz", "To", "Hz", 1000.0, 24000.0, 24000.0, 1.0, "Leave the leak above this frequency."),
    Control::switch("keep_attacks", "Keep attacks", true, "Extra lets the start of each note through."),
];

pub const REPAIR: Repair = Repair {
    kind: "bleed",
    label: "Bleed from another track",
    help: "Takes out another instrument that leaked into this microphone, using that instrument's own track.",
    controls: CONTROLS,
    lists: &[],
    reference: true,
    find,
    run,
};

/// Block transforms for long correlations and filtering with `taps` taps.
struct Blocks {
    fft: Fft,
    size: usize,
    block: usize,
}

type Spectrum = (Vec<f32>, Vec<f32>);

impl Blocks {
    fn new(taps: usize) -> Blocks {
        let size = (4 * taps).next_power_of_two().max(1 << 13);
        Blocks { fft: Fft::new(size), size, block: size - taps }
    }

    fn spectrum(&self, x: &[f32], from: isize, len: usize) -> Spectrum {
        let mut re = vec![0.0f32; self.size];
        let mut im = vec![0.0f32; self.size];
        for (i, v) in re.iter_mut().take(len).enumerate() {
            let at = from + i as isize;
            if at >= 0 && (at as usize) < x.len() {
                *v = x[at as usize];
            }
        }
        self.fft.run(&mut re, &mut im);
        (re, im)
    }

    /// `sum over n of x[n] * y[n + k]` for `k` below `taps`.
    fn correlate(&self, x: &[f32], y: &[f32], taps: usize) -> Vec<f64> {
        let mut out = vec![0.0f64; taps];
        for s in (0..x.len()).step_by(self.block) {
            let (xr, xi) = self.spectrum(x, s as isize, self.block);
            let (mut yr, mut yi) = self.spectrum(y, s as isize, self.block + taps);
            for i in 0..self.size {
                let (a, b) = (yr[i], yi[i]);
                yr[i] = xr[i] * a + xi[i] * b;
                yi[i] = xr[i] * b - xi[i] * a;
            }
            self.fft.back(&mut yr, &mut yi);
            for (o, &v) in out.iter_mut().zip(&yr) {
                *o += v as f64;
            }
        }
        out
    }

    /// `x` through the filter `h`, as long as `x`.
    fn filter(&self, x: &[f32], h: &[f64]) -> Vec<f32> {
        let taps: Vec<f32> = h.iter().map(|&v| v as f32).collect();
        let (hr, hi) = self.spectrum(&taps, 0, taps.len());
        let mut out = vec![0.0f32; x.len()];
        for s in (0..x.len()).step_by(self.block) {
            let (mut xr, mut xi) = self.spectrum(x, s as isize, self.block);
            for i in 0..self.size {
                let (a, b) = (xr[i], xi[i]);
                xr[i] = a * hr[i] - b * hi[i];
                xi[i] = a * hi[i] + b * hr[i];
            }
            self.fft.back(&mut xr, &mut xi);
            for (o, &v) in out[s..].iter_mut().zip(&xr) {
                *o += v;
            }
        }
        out
    }
}

/// Solve the symmetric Toeplitz system with first column `r` for `g`.
fn levinson(r: &[f64], g: &[f64]) -> Vec<f64> {
    let n = g.len();
    let mut a = vec![0.0; n];
    let mut x = vec![0.0; n];
    a[0] = 1.0;
    let mut err = r[0];
    x[0] = g[0] / r[0];
    let mut old = vec![0.0; n];
    for m in 1..n {
        let mut acc = 0.0;
        for i in 0..m {
            acc += a[i] * r[m - i];
        }
        let k = -acc / err;
        old[..=m].copy_from_slice(&a[..=m]);
        for i in 1..=m {
            a[i] = old[i] + k * old[m - i];
        }
        err *= 1.0 - k * k;
        if !(err > 0.0) {
            break;
        }
        let mut e = 0.0;
        for i in 0..m {
            e += x[i] * r[m - i];
        }
        let q = (g[m] - e) / err;
        for i in 0..=m {
            x[i] += q * a[m - i];
        }
    }
    x
}

/// How many samples `d` runs behind `r`, within `search`.
fn delay(r: &[f32], d: &[f32], search: usize) -> isize {
    let size = (4 * search + 16384).next_power_of_two();
    let block = size - 2 * search;
    let blocks = Blocks { fft: Fft::new(size), size, block };
    let (mut re, mut im) = (vec![0.0f64; size], vec![0.0f64; size]);
    for s in (0..r.len()).step_by(block) {
        let (xr, xi) = blocks.spectrum(r, s as isize, block);
        let (yr, yi) = blocks.spectrum(d, s as isize - search as isize, block + 2 * search);
        for i in 0..size {
            re[i] += (xr[i] * yr[i] + xi[i] * yi[i]) as f64;
            im[i] += (xr[i] * yi[i] - xi[i] * yr[i]) as f64;
        }
    }
    let top = re.iter().zip(&im).map(|(a, b)| a * a + b * b).fold(0.0, f64::max);
    let (mut wr, mut wi) = (vec![0.0f32; size], vec![0.0f32; size]);
    for i in 0..size {
        let mag = sqrt(re[i] * re[i] + im[i] * im[i]) + 1e-4 * sqrt(top) + 1e-20;
        wr[i] = (re[i] / mag) as f32;
        wi[i] = (im[i] / mag) as f32;
    }
    blocks.fft.back(&mut wr, &mut wi);
    let mut best = search;
    for j in 0..=2 * search {
        if wr[j].abs() > wr[best].abs() {
            best = j;
        }
    }
    best as isize - search as isize
}

fn energy(x: &[f32]) -> f64 {
    x.iter().map(|&v| (v as f64) * (v as f64)).sum()
}

const FRAME: usize = 480;
const MARGIN: isize = 96;
const PASSES: usize = 6;

/// The leak of `r` found in `d`, and the delay between them.
fn leak(r: &[f32], d: &[f32], taps: usize, search: usize) -> (Vec<f32>, isize) {
    let lag = delay(r, d, search);
    let shift = lag - MARGIN;
    let moved: Vec<f32> = (0..d.len() as isize)
        .map(|i| {
            let at = i - shift;
            if at >= 0 && (at as usize) < r.len() { r[at as usize] } else { 0.0 }
        })
        .collect();
    let nothing = vec![0.0f32; d.len()];
    if energy(&moved) < 1e-9 || energy(d) < 1e-9 {
        return (nothing, lag);
    }
    let blocks = Blocks::new(taps);
    let mut auto = blocks.correlate(&moved, &moved, taps);
    auto[0] = auto[0] * (1.0 + 1e-4) + 1e-9;
    let mut leak = fit(&blocks, &auto, &moved, d, None);
    // A filter this long explains some of any sound by chance. Two filters
    // learned from different moments agree only on what is really there.
    let a = fit(&blocks, &auto, &moved, d, Some(0));
    let b = fit(&blocks, &auto, &moved, d, Some(1));
    let both: f64 = a.iter().zip(&b).map(|(&x, &y)| x as f64 * y as f64).sum();
    let agree = (2.0 * both / (energy(&a) + energy(&b)).max(1e-20)).clamp(0.0, 1.0) as f32;
    // A leak arrives quieter than it was at its own microphone. A path that has
    // to amplify is cancelling this recording's sound as the other track heard it.
    let keep = if agree < 0.25 || energy(&leak) > energy(&moved) { 0.0 } else { agree };
    leak.iter_mut().for_each(|v| *v *= keep);
    (leak, lag)
}

/// The filtered reference that best matches `d`, learned from all of it or from
/// half of its short pieces.
fn fit(blocks: &Blocks, auto: &[f64], moved: &[f32], d: &[f32], half: Option<usize>) -> Vec<f32> {
    let used = |frame: usize| match half {
        // Short pieces in a scrambled order, so both halves hear every sound.
        Some(h) if (((frame / 9) as u32).wrapping_mul(0x9e37_79b9) >> 31) as usize != h => 0.0f32,
        _ => 1.0,
    };
    // Learn from the moments where the other instrument is what is heard: there
    // the recording is at its quietest next to the reference.
    let ratios: Vec<(f64, f64)> = d.chunks(FRAME).zip(moved.chunks(FRAME)).map(|(d, r)| (energy(d), energy(r))).collect();
    // The ratio below which a fifth of the reference's energy lies.
    let mut sorted: Vec<(f64, f64)> = ratios.iter().filter(|x| x.1 > 0.0).map(|x| (x.0 / x.1, x.1)).collect();
    sorted.sort_by(|a, b| a.0.total_cmp(&b.0));
    let total: f64 = sorted.iter().map(|x| x.1).sum();
    let mut seen = 0.0;
    let low = sorted.iter().find(|x| { seen += x.1; seen >= 0.2 * total }).map_or(1.0, |x| x.0).max(1e-9);
    let weight: Vec<f32> = ratios
        .iter()
        .enumerate()
        .map(|(frame, &(d, r))| {
            let q = low / (d / r.max(1e-12)).max(low);
            (q * q).max(1e-4) as f32 * used(frame)
        })
        .collect();
    let weighed = |x: &mut [f32]| {
        for (part, &w) in x.chunks_mut(FRAME).zip(&weight) {
            part.iter_mut().for_each(|v| *v *= w);
        }
    };
    let mean = ratios.iter().zip(&weight).map(|(x, &w)| x.1 * w as f64).sum::<f64>() / ratios.iter().map(|x| x.1).sum::<f64>().max(1e-12);
    let mut part = d.to_vec();
    weighed(&mut part);
    let scale = 1.0 / mean.max(1e-3);
    let mut h: Vec<f64> = levinson(auto, &blocks.correlate(moved, &part, auto.len())).iter().map(|v| v * scale).collect();
    let mut leak = blocks.filter(moved, &h);
    for _ in 0..PASSES {
        let mut error: Vec<f32> = d.iter().zip(&leak).map(|(a, b)| a - b).collect();
        weighed(&mut error);
        let step = levinson(auto, &blocks.correlate(moved, &error, auto.len()));
        h.iter_mut().zip(&step).for_each(|(a, b)| *a += 1.5 * b);
        leak = blocks.filter(moved, &h);
    }
    leak
}

const SIZE: usize = 2048;
const HOP: usize = 512;

/// Range, and the extra turning down of what is left.
fn shape(d: &[f32], leak: &[f32], p: &Params) -> Vec<f32> {
    let amount = p.num("amount") as f32;
    let extra = p.num("extra") as f32;
    let (lo, hi) = (p.num("lo_hz"), p.num("hi_hz"));
    let mut taken: Vec<f32> = leak.iter().map(|&v| v * amount).collect();
    let stft = Stft::new(SIZE, HOP);
    let hz = RATE / SIZE as f64;
    let (mut re, mut im) = (vec![0.0; SIZE], vec![0.0; SIZE]);
    if lo > 20.0 || hi < 24000.0 {
        let mut out = vec![0.0f32; d.len()];
        for k in 0..stft.frames(d.len()) {
            stft.analyze(&taken, k, &mut re, &mut im);
            for b in 0..stft.bins() {
                let f = b as f64 * hz;
                if f < lo || f > hi {
                    re[b] = 0.0;
                    im[b] = 0.0;
                }
            }
            stft.add(&mut re, &mut im, k, &mut out);
        }
        taken = out;
    }
    let rest: Vec<f32> = d.iter().zip(&taken).map(|(a, b)| a - b).collect();
    if extra == 0.0 {
        return rest;
    }
    let attacks = p.on("keep_attacks");
    let mut out = vec![0.0f32; d.len()];
    let (mut lr, mut li) = (vec![0.0; SIZE], vec![0.0; SIZE]);
    let mut before = f32::MAX;
    for k in 0..stft.frames(d.len()) {
        stft.analyze(&rest, k, &mut re, &mut im);
        stft.analyze(&taken, k, &mut lr, &mut li);
        // How loud what stays is, apart from the leak's loud bins.
        let mut own = 0.0f32;
        for b in 0..stft.bins() {
            own += (re[b] * re[b] + im[b] * im[b] - lr[b] * lr[b] - li[b] * li[b]).max(0.0);
        }
        let attack = attacks && own > 2.0 * before;
        before = own.max(1e-9);
        if !attack {
            for b in 0..stft.bins() {
                let left = 0.5 * (lr[b] * lr[b] + li[b] * li[b]);
                let now = (re[b] * re[b] + im[b] * im[b]).max(1e-20);
                let g = sqrt((1.0 - extra * left / now).max(0.06) as f64) as f32;
                re[b] *= g;
                im[b] *= g;
            }
        }
        stft.add(&mut re, &mut im, k, &mut out);
    }
    out
}

fn process(audio: &Audio, p: &Params) -> Result<([Vec<f32>; 2], isize, f64), String> {
    let other = audio.reference.as_ref().ok_or("Bleed needs the other track's recording.")?;
    let taps = (p.num("path_ms") * 1e-3 * RATE) as usize + MARGIN as usize;
    let search = (p.num("search_ms") * 1e-3 * RATE) as usize;
    let sum: Vec<f32> = other.ch[0].iter().zip(&other.ch[1]).map(|(a, b)| 0.5 * (a + b)).collect();
    let mut out = [audio.ch[0].clone(), audio.ch[1].clone()];
    let (mut lag, mut gone, mut all) = (0, 0.0, 0.0);
    for c in 0..audio.work() {
        let r = if audio.mono || other.mono { &sum } else { &other.ch[c] };
        let d = &audio.ch[c];
        let (found, at) = leak(r, d, taps, search);
        out[c] = shape(d, &found, p);
        lag = at;
        gone += d.iter().zip(&out[c]).map(|(a, b)| ((a - b) as f64) * ((a - b) as f64)).sum::<f64>();
        all += energy(d);
    }
    Ok((out, lag, 10.0 * log10(gone / all.max(1e-20) + 1e-20)))
}

fn report(audio: &Audio, lag: isize, level: f64) -> Report {
    let marks = if level > -50.0 { vec![Mark { a: 0, b: audio.frames(), strength: level, channels: 3 }] } else { Vec::new() };
    Report { marks, info: vec![("delay_ms", n((lag as f64 / RATE * 1e5).round() / 100.0)), ("removed_db", n((level.max(-200.0) * 10.0).round() / 10.0))] }
}

fn find(audio: &Audio, p: &Params) -> Result<Report, String> {
    let (_, lag, level) = process(audio, p)?;
    Ok(report(audio, lag, level))
}

fn run(audio: &mut Audio, p: &Params) -> Result<Report, String> {
    let (out, lag, level) = process(audio, p)?;
    audio.ch = out;
    Ok(report(audio, lag, level))
}
