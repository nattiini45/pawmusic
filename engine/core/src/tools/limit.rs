//! `paw:limit`: the true-peak limiter Live's output stage uses, as a tool. A
//! linear-phase low-pass at 0.45 of the sample rate keeps content off Nyquist,
//! an 8-phase detector reconstructs the peaks between samples and aims 0.4 dB
//! under the ceiling, and the gain ramps in across 1.5 ms of lookahead. No
//! make-up gain. Frames that need no reduction pass at unity gain.

use crate::math::{exp, lin_to_db, pow, sin, sqrt, PI};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, RATE};

#[path = "finish_dsp.rs"]
pub mod dsp;
#[path = "limit_master.rs"]
pub mod master;
#[cfg(test)]
#[path = "finish_tests.rs"]
mod finish_tests;

pub(super) const MARGIN_DB: f64 = 0.4;
const LOOK: usize = 72;
const PHASES: usize = 8;
const TAPS: usize = 32;
const KAISER: f64 = 8.6;
pub(super) const BAND_TAPS: usize = 63;
const BAND_CUTOFF: f64 = 0.45;
const BAND_KAISER: f64 = 8.0;
const DELAY: usize = LOOK + TAPS / 2;
const SIZE: usize = 1024;
/// Delay in samples from input to output.
pub const LATENCY: usize = DELAY + (BAND_TAPS - 1) / 2;

const CEILING: usize = 0;
const RELEASE: usize = 1;

const CONTROLS: &[Control] = &[
    Control::linear("ceiling_db", "Ceiling", "dB", -24.0, 0.0, -1.0, 0.1, "The true peak the output stays under."),
    Control::log("release_ms", "Release", "ms", 10.0, 1000.0, 100.0, 1.0, "How fast the level comes back after a peak."),
];

fn bessel0(x: f64) -> f64 {
    let (mut sum, mut term) = (1.0, 1.0);
    for k in 1..40 {
        term *= (x / (2.0 * k as f64)) * (x / (2.0 * k as f64));
        sum += term;
    }
    sum
}

fn sinc(x: f64) -> f64 {
    if x == 0.0 { 1.0 } else { sin(PI * x) / (PI * x) }
}

/// The detector of versions 1 and 2, behind their band limit.
pub(super) fn kernel() -> Vec<f64> {
    kernel_of(TAPS, KAISER)
}

/// Version 3 has no band limit, so its detector reads true to 23 kHz at 48 kHz
/// and takes the delay the band limit had.
pub(super) fn wide_kernel() -> Vec<f64> {
    kernel_of(TAPS + BAND_TAPS - 1, 6.0)
}

/// One row of `taps` coefficients per phase, each normalised to unity gain.
fn kernel_of(taps: usize, beta: f64) -> Vec<f64> {
    let half = taps as f64 / 2.0;
    let mut h = vec![0.0; PHASES * taps];
    for phase in 0..PHASES {
        let mut sum = 0.0;
        for k in 0..taps {
            let x = k as f64 - (half - 1.0) - phase as f64 / PHASES as f64;
            let u = x / half;
            let w = if u.abs() <= 1.0 { bessel0(beta * sqrt(1.0 - u * u)) / bessel0(beta) } else { 0.0 };
            h[phase * taps + k] = sinc(x) * w;
            sum += h[phase * taps + k];
        }
        for v in &mut h[phase * taps..(phase + 1) * taps] {
            *v /= sum;
        }
    }
    h
}

/// The band limit: a Kaiser-windowed sinc with unity gain at DC.
pub(super) fn band() -> Vec<f64> {
    let m = (BAND_TAPS - 1) as f64 / 2.0;
    let mut f: Vec<f64> = (0..BAND_TAPS)
        .map(|k| {
            let x = k as f64 - m;
            let u = x / m;
            let w = bessel0(BAND_KAISER * sqrt((1.0 - u * u).max(0.0))) / bessel0(BAND_KAISER);
            (if x == 0.0 { 2.0 * BAND_CUTOFF } else { sin(2.0 * PI * BAND_CUTOFF * x) / (PI * x) }) * w
        })
        .collect();
    let sum: f64 = f.iter().sum();
    for v in &mut f {
        *v /= sum;
    }
    f
}

struct Limit {
    h: Vec<f64>,
    f: Vec<f64>,
    target: f64,
    release: f64,
    /// Histories are kept twice, so the newest samples are contiguous.
    fl: [f64; 2 * BAND_TAPS],
    fr: [f64; 2 * BAND_TAPS],
    fp: usize,
    fq: usize,
    hl: [f64; 2 * TAPS],
    hr: [f64; 2 * TAPS],
    hp: usize,
    quiet: usize,
    dl: [f32; SIZE],
    dr: [f32; SIZE],
    /// Monotonic queue of (needed gain, frame) over the lookahead window.
    qv: [f64; SIZE],
    qi: [usize; SIZE],
    qh: usize,
    qt: usize,
    env: [f64; SIZE],
    sum: f64,
    below: i32,
    depth: f64,
    n: usize,
    w: usize,
}

impl Limit {
    fn sample(&mut self, l: f32, r: f32) -> (f32, f32, f64) {
        let fp = self.fp;
        self.fl[fp] = l as f64;
        self.fl[fp + BAND_TAPS] = l as f64;
        self.fr[fp] = r as f64;
        self.fr[fp + BAND_TAPS] = r as f64;
        self.fp = (fp + 1) % BAND_TAPS;
        self.fq = if l == 0.0 && r == 0.0 { self.fq.saturating_add(1) } else { 0 };
        let (mut bl, mut br) = (0.0, 0.0);
        if self.fq < BAND_TAPS {
            let base = self.fp;
            for q in 0..BAND_TAPS {
                bl += self.f[q] * self.fl[base + q];
                br += self.f[q] * self.fr[base + q];
            }
        }
        let (l, r) = (bl as f32, br as f32);
        let w = self.w;
        self.dl[w] = l;
        self.dr[w] = r;
        let hp = self.hp;
        self.hl[hp] = l as f64;
        self.hl[hp + TAPS] = l as f64;
        self.hr[hp] = r as f64;
        self.hr[hp + TAPS] = r as f64;
        self.hp = (hp + 1) % TAPS;
        self.quiet = if l == 0.0 && r == 0.0 { self.quiet.saturating_add(1) } else { 0 };
        let mut peak = 0.0f64;
        if self.quiet < TAPS {
            let base = self.hp;
            for phase in 0..PHASES {
                let (mut a, mut b) = (0.0, 0.0);
                let off = phase * TAPS;
                for q in 0..TAPS {
                    let c = self.h[off + q];
                    a += c * self.hl[base + q];
                    b += c * self.hr[base + q];
                }
                peak = peak.max(a.abs()).max(b.abs());
            }
        }
        let need = if peak > self.target { self.target / peak } else { 1.0 };
        let idx = self.n;
        self.n = idx.wrapping_add(1);
        while self.qt > self.qh && self.qv[(self.qt - 1) % SIZE] >= need {
            self.qt -= 1;
        }
        self.qv[self.qt % SIZE] = need;
        self.qi[self.qt % SIZE] = idx;
        self.qt += 1;
        while self.qi[self.qh % SIZE] + LOOK < idx {
            self.qh += 1;
        }
        self.depth = (1.0 - self.qv[self.qh % SIZE]).max(self.depth * self.release);
        if self.depth < 1e-6 {
            self.depth = 0.0;
        }
        let env = 1.0 - self.depth;
        let old = self.env[idx.wrapping_add(SIZE - LOOK - 1) % SIZE];
        if old < 1.0 {
            self.below -= 1;
        }
        if env < 1.0 {
            self.below += 1;
        }
        self.sum += env - old;
        self.env[idx % SIZE] = env;
        let g = if self.below == 0 {
            self.sum = (LOOK + 1) as f64;
            1.0
        } else {
            (self.sum / (LOOK + 1) as f64).min(1.0)
        };
        let rd = (w + SIZE - DELAY) % SIZE;
        let out = if g == 1.0 { (self.dl[rd], self.dr[rd]) } else { ((self.dl[rd] as f64 * g) as f32, (self.dr[rd] as f64 * g) as f32) };
        self.w = (w + 1) % SIZE;
        (out.0, out.1, g)
    }
}

impl Tool for Limit {
    fn latency(&self) -> usize {
        LATENCY
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if crate::tools::reverb::space::planted::planted(crate::tools::reverb::space::planted::Fault::Leftover) {
            return;
        }
        self.fl = [0.0; 2 * BAND_TAPS];
        self.fr = [0.0; 2 * BAND_TAPS];
        self.fp = 0;
        self.fq = BAND_TAPS;
        self.hl = [0.0; 2 * TAPS];
        self.hr = [0.0; 2 * TAPS];
        self.hp = 0;
        self.quiet = TAPS;
        self.dl = [0.0; SIZE];
        self.dr = [0.0; SIZE];
        self.qv = [0.0; SIZE];
        self.qi = [0; SIZE];
        self.qh = 0;
        self.qt = 0;
        self.env = [1.0; SIZE];
        self.sum = (LOOK + 1) as f64;
        self.below = 0;
        self.depth = 0.0;
        self.n = 0;
        self.w = 0;
    }
    fn update(&mut self, p: &Params) {
        self.target = pow(10.0, p.get(CEILING) / 20.0) * pow(10.0, -MARGIN_DB / 20.0);
        self.release = exp(-1.0 / (p.get(RELEASE) * 1e-3 * RATE));
    }
    fn process(&mut self, io: &mut Io) {
        let mut least = 1.0f64;
        for i in 0..io.len() {
            let (l, r, g) = self.sample(io.left[i], io.right[i]);
            io.left[i] = l;
            io.right[i] = r;
            least = least.min(g);
        }
        io.meters[0] = if least < 1.0 { -lin_to_db(least) as f32 } else { 0.0 };
        #[cfg(test)]
        crate::tools::reverb::space::planted::spoil(io);
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let mut t = Box::new(Limit {
        h: kernel(),
        f: band(),
        target: 1.0,
        release: 0.0,
        fl: [0.0; 2 * BAND_TAPS],
        fr: [0.0; 2 * BAND_TAPS],
        fp: 0,
        fq: 0,
        hl: [0.0; 2 * TAPS],
        hr: [0.0; 2 * TAPS],
        hp: 0,
        quiet: 0,
        dl: [0.0; SIZE],
        dr: [0.0; SIZE],
        qv: [0.0; SIZE],
        qi: [0; SIZE],
        qh: 0,
        qt: 0,
        env: [1.0; SIZE],
        sum: 0.0,
        below: 0,
        depth: 0.0,
        n: 0,
        w: 0,
    });
    t.reset();
    t.update(params);
    t
}

const _: () = assert!(SIZE > DELAY + LOOK);

pub const DEFS: &[Def] = &[Def {
    kind: "paw:limit",
    version: 1,
    label: "Limiter",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["reduction_db"],
    auto: Auto::NONE,
    make,
}, master::DEF, master::DEF_3, master::DEF_4];
