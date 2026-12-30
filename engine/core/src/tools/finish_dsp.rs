//! Parts the mastering tools share: paired (left, right) filter sums in
//! WebAssembly SIMD, the true-peak detector, the lookahead gain envelope and
//! small filters.
//!
//! The scalar and SIMD paths do the same operations in the same order for each
//! side, so both give the same bits.

use crate::math::{flush, sqrt, tan, PI};
use crate::tool::RATE;

/// `sum(c[k] * h[k])` for both sides of an interleaved history.
#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn dot_pair(c: &[f64], h: &[[f64; 2]]) -> [f64; 2] {
    use core::arch::wasm32::*;
    let n = c.len().min(h.len());
    let mut acc = f64x2_splat(0.0);
    for k in 0..n {
        // Safety: k is inside both slices, and a pair is 16 bytes.
        unsafe {
            let x = v128_load(h.as_ptr().add(k) as *const v128);
            acc = f64x2_add(acc, f64x2_mul(f64x2_splat(*c.get_unchecked(k)), x));
        }
    }
    [f64x2_extract_lane::<0>(acc), f64x2_extract_lane::<1>(acc)]
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(always)]
pub fn dot_pair(c: &[f64], h: &[[f64; 2]]) -> [f64; 2] {
    let mut acc = [0.0f64; 2];
    for (c, x) in c.iter().zip(h) {
        acc[0] += c * x[0];
        acc[1] += c * x[1];
    }
    acc
}

/// `dot_pair` for a long filter: four sums run side by side, so no addition
/// waits for the one before. It rounds differently, so the filters of older
/// tool versions stay on `dot_pair`.
#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn dot_pair_long(c: &[f64], h: &[[f64; 2]]) -> [f64; 2] {
    use core::arch::wasm32::*;
    let n = c.len().min(h.len());
    let mut acc = [f64x2_splat(0.0); 4];
    let mut k = 0;
    while k + 4 <= n {
        for (j, a) in acc.iter_mut().enumerate() {
            // Safety: k + j is inside both slices, and a pair is 16 bytes.
            unsafe {
                let x = v128_load(h.as_ptr().add(k + j) as *const v128);
                *a = f64x2_add(*a, f64x2_mul(f64x2_splat(*c.get_unchecked(k + j)), x));
            }
        }
        k += 4;
    }
    let sum = f64x2_add(f64x2_add(acc[0], acc[1]), f64x2_add(acc[2], acc[3]));
    let rest = dot_pair(&c[k..n], &h[k..n]);
    [f64x2_extract_lane::<0>(sum) + rest[0], f64x2_extract_lane::<1>(sum) + rest[1]]
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(always)]
pub fn dot_pair_long(c: &[f64], h: &[[f64; 2]]) -> [f64; 2] {
    let n = c.len().min(h.len());
    let mut acc = [[0.0f64; 2]; 4];
    let mut k = 0;
    while k + 4 <= n {
        for (j, a) in acc.iter_mut().enumerate() {
            a[0] += c[k + j] * h[k + j][0];
            a[1] += c[k + j] * h[k + j][1];
        }
        k += 4;
    }
    let rest = dot_pair(&c[k..n], &h[k..n]);
    [0, 1].map(|s| (acc[0][s] + acc[1][s]) + (acc[2][s] + acc[3][s]) + rest[s])
}

/// Filter states below this are silence.
const QUIET: f64 = 1e-20;

/// Two values worked on at once: a WebAssembly vector, or two numbers. Every
/// operation is the same on each side, so both forms give the same bits.
#[cfg(target_arch = "wasm32")]
pub use pair_wasm::Pair;
#[cfg(not(target_arch = "wasm32"))]
pub use pair_plain::Pair;

#[cfg(target_arch = "wasm32")]
mod pair_wasm {
    use core::arch::wasm32::*;

    #[derive(Clone, Copy)]
    pub struct Pair(v128);

    impl Pair {
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> Pair {
            Pair(f64x2(a, b))
        }
        #[inline(always)]
        pub fn splat(a: f64) -> Pair {
            Pair(f64x2_splat(a))
        }
        #[inline(always)]
        pub fn get(self) -> [f64; 2] {
            [f64x2_extract_lane::<0>(self.0), f64x2_extract_lane::<1>(self.0)]
        }
        #[inline(always)]
        pub fn sqrt(self) -> Pair {
            Pair(f64x2_sqrt(self.0))
        }
        #[inline(always)]
        pub fn abs(self) -> Pair {
            Pair(f64x2_abs(self.0))
        }
        /// The larger of each side; neither may be a bad number.
        #[inline(always)]
        pub fn max(self, o: Pair) -> Pair {
            Pair(f64x2_pmax(self.0, o.0))
        }
        #[inline(always)]
        pub fn min(self, o: Pair) -> Pair {
            Pair(f64x2_pmin(self.0, o.0))
        }
        /// `a` where `self > over`, else `b`, side by side.
        #[inline(always)]
        pub fn pick(self, over: Pair, a: Pair, b: Pair) -> Pair {
            Pair(v128_bitselect(a.0, b.0, f64x2_gt(self.0, over.0)))
        }
        #[inline(always)]
        pub fn all_above(self, o: Pair) -> bool {
            i64x2_all_true(f64x2_gt(self.0, o.0))
        }
        #[inline(always)]
        pub fn flush(self) -> Pair {
            Pair(v128_and(self.0, f64x2_ge(f64x2_abs(self.0), f64x2_splat(1e-25))))
        }
        /// A filter's two states, zeroed on a side where both are too small.
        #[inline(always)]
        pub fn rest(a: Pair, b: Pair) -> [Pair; 2] {
            let t = f64x2_splat(super::QUIET);
            let quiet = v128_and(f64x2_lt(f64x2_abs(a.0), t), f64x2_lt(f64x2_abs(b.0), t));
            [Pair(v128_andnot(a.0, quiet)), Pair(v128_andnot(b.0, quiet))]
        }
    }
    macro_rules! op {
        ($trait:ident, $name:ident, $f:ident) => {
            impl core::ops::$trait for Pair {
                type Output = Pair;
                #[inline(always)]
                fn $name(self, o: Pair) -> Pair {
                    Pair($f(self.0, o.0))
                }
            }
        };
    }
    op!(Add, add, f64x2_add);
    op!(Sub, sub, f64x2_sub);
    op!(Mul, mul, f64x2_mul);
    op!(Div, div, f64x2_div);
}

#[cfg(not(target_arch = "wasm32"))]
mod pair_plain {
    #[derive(Clone, Copy)]
    pub struct Pair([f64; 2]);

    impl Pair {
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> Pair {
            Pair([a, b])
        }
        #[inline(always)]
        pub fn splat(a: f64) -> Pair {
            Pair([a, a])
        }
        #[inline(always)]
        pub fn get(self) -> [f64; 2] {
            self.0
        }
        #[inline(always)]
        pub fn sqrt(self) -> Pair {
            Pair(self.0.map(f64::sqrt))
        }
        #[inline(always)]
        pub fn abs(self) -> Pair {
            Pair(self.0.map(f64::abs))
        }
        #[inline(always)]
        pub fn max(self, o: Pair) -> Pair {
            Pair([0, 1].map(|i| if self.0[i] < o.0[i] { o.0[i] } else { self.0[i] }))
        }
        #[inline(always)]
        pub fn min(self, o: Pair) -> Pair {
            Pair([0, 1].map(|i| if o.0[i] < self.0[i] { o.0[i] } else { self.0[i] }))
        }
        #[inline(always)]
        pub fn pick(self, over: Pair, a: Pair, b: Pair) -> Pair {
            Pair([0, 1].map(|i| if self.0[i] > over.0[i] { a.0[i] } else { b.0[i] }))
        }
        #[inline(always)]
        pub fn all_above(self, o: Pair) -> bool {
            self.0[0] > o.0[0] && self.0[1] > o.0[1]
        }
        #[inline(always)]
        pub fn flush(self) -> Pair {
            Pair(self.0.map(crate::math::flush))
        }
        #[inline(always)]
        pub fn rest(a: Pair, b: Pair) -> [Pair; 2] {
            let (mut a, mut b) = (a, b);
            for i in 0..2 {
                if a.0[i].abs() < super::QUIET && b.0[i].abs() < super::QUIET {
                    (a.0[i], b.0[i]) = (0.0, 0.0);
                }
            }
            [a, b]
        }
    }
    macro_rules! op {
        ($trait:ident, $name:ident, $o:tt) => {
            impl core::ops::$trait for Pair {
                type Output = Pair;
                #[inline(always)]
                fn $name(self, o: Pair) -> Pair {
                    Pair([self.0[0] $o o.0[0], self.0[1] $o o.0[1]])
                }
            }
        };
    }
    op!(Add, add, +);
    op!(Sub, sub, -);
    op!(Mul, mul, *);
    op!(Div, div, /);
}

/// The same second-order filter as [`Svf`], both sides at once.
#[derive(Clone, Copy)]
pub struct PairSvf {
    a: [Pair; 3],
    m: [Pair; 3],
    s: [Pair; 2],
}

impl PairSvf {
    /// Takes the tuning of `from` and keeps the running state.
    pub fn tune(&mut self, from: &Svf) {
        self.a = [Pair::splat(from.a1), Pair::splat(from.a2), Pair::splat(from.a3)];
        self.m = from.m.map(Pair::splat);
    }
    pub fn clear(&mut self) {
        self.s = [Pair::splat(0.0); 2];
    }
    #[inline(always)]
    pub fn tick(&mut self, x: Pair) -> Pair {
        let [a1, a2, a3] = self.a;
        let v3 = x - self.s[1];
        let v1 = a1 * self.s[0] + a2 * v3;
        let v2 = self.s[1] + a2 * self.s[0] + a3 * v3;
        let two = Pair::splat(2.0);
        self.s = Pair::rest(two * v1 - self.s[0], two * v2 - self.s[1]);
        self.m[0] * x + self.m[1] * v1 + self.m[2] * v2
    }
}

impl Default for PairSvf {
    fn default() -> PairSvf {
        PairSvf { a: [Pair::splat(0.0); 3], m: [Pair::splat(0.0); 3], s: [Pair::splat(0.0); 2] }
    }
}

/// Keeps only the middle below a split: what a fourth-order Linkwitz-Riley
/// split (JAES 1976) gives when the low side is thrown away, worked out directly.
/// The sides are high-passed and the middle goes through the split's all pass,
/// so the two stay in step.
#[derive(Clone, Copy, Default)]
pub struct BassMono {
    side: [Svf; 2],
    middle: Svf,
}

impl BassMono {
    pub fn set(&mut self, hz: f64) {
        let q = core::f64::consts::FRAC_1_SQRT_2;
        for f in &mut self.side {
            f.set_high_pass(hz, q);
        }
        self.middle.set_all_pass(hz, q);
    }
    pub fn clear(&mut self) {
        self.side.iter_mut().for_each(Svf::clear);
        self.middle.clear();
    }
    /// Turns both sides of a sound the way the split turns what it keeps: both
    /// outputs of a Linkwitz-Riley split are in phase with the all pass of the
    /// middle. `[left, right]` in and out, on a filter used for nothing else.
    #[inline(always)]
    pub fn turn(&mut self, x: [f64; 2]) -> [f64; 2] {
        [self.middle.tick(0, x[0]), self.middle.tick(1, x[1])]
    }
    /// `[middle, side]` in and out.
    #[inline(always)]
    pub fn tick(&mut self, ms: [f64; 2]) -> [f64; 2] {
        let side = self.side[0].tick(0, ms[1]);
        [self.middle.tick(0, ms[0]), self.side[1].tick(0, side)]
    }
}

/// The last `len` stereo samples, stored twice so the newest are contiguous,
/// oldest first.
#[derive(Clone)]
pub struct History {
    buf: Vec<[f64; 2]>,
    len: usize,
    at: usize,
}

impl History {
    pub fn new(len: usize) -> History {
        History { buf: vec![[0.0; 2]; 2 * len], len, at: 0 }
    }
    #[inline(always)]
    pub fn push(&mut self, x: [f64; 2]) {
        self.buf[self.at] = x;
        self.buf[self.at + self.len] = x;
        self.at = if self.at + 1 == self.len { 0 } else { self.at + 1 };
    }
    #[inline(always)]
    pub fn window(&self) -> &[[f64; 2]] {
        &self.buf[self.at..self.at + self.len]
    }
    pub fn clear(&mut self) {
        self.buf.fill([0.0; 2]);
        self.at = 0;
    }
}

/// A delay of whole samples for a pair.
#[derive(Clone)]
pub struct Delay {
    buf: Vec<[f64; 2]>,
    at: usize,
}

impl Delay {
    pub fn new(len: usize) -> Delay {
        Delay { buf: vec![[0.0; 2]; len], at: 0 }
    }
    #[inline(always)]
    pub fn tick(&mut self, x: [f64; 2]) -> [f64; 2] {
        if self.buf.is_empty() {
            return x;
        }
        let out = self.buf[self.at];
        self.buf[self.at] = x;
        self.at = if self.at + 1 == self.buf.len() { 0 } else { self.at + 1 };
        out
    }
    pub fn clear(&mut self) {
        self.buf.fill([0.0; 2]);
        self.at = 0;
    }
    /// Takes over the state of a delay of the same length, without allocating.
    pub fn copy_from(&mut self, other: &Delay) {
        self.buf.copy_from_slice(&other.buf);
        self.at = other.at;
    }
}

/// The lookahead gain envelope of the clean limiter (`limit.rs`): the smallest
/// needed gain over `look + 1` samples, a release, and a moving average of
/// `ramp` samples. With `ramp <= look + 1` the gain at a peak is never above the
/// gain the peak needs.
#[derive(Clone)]
pub struct Envelope {
    look: usize,
    ramp: usize,
    mask: usize,
    /// Monotonic queue of (needed gain, frame).
    qv: Vec<f64>,
    qi: Vec<usize>,
    qh: usize,
    qt: usize,
    env: Vec<f64>,
    sum: f64,
    below: i32,
    depth: f64,
    slow: f64,
    n: usize,
    /// Samples the smallest needed gain is kept after it has gone by.
    hold: usize,
    /// A second moving average behind the first, so the gain bends instead of
    /// turning a corner.
    second: Option<Average>,
}

/// A moving average of gains that rests at exactly one while nothing moves.
#[derive(Clone)]
struct Average {
    values: Vec<f64>,
    at: usize,
    sum: f64,
    below: i32,
}

impl Average {
    fn new(len: usize) -> Average {
        Average { values: vec![1.0; len], at: 0, sum: len as f64, below: 0 }
    }
    fn clear(&mut self) {
        self.values.fill(1.0);
        (self.at, self.sum, self.below) = (0, self.values.len() as f64, 0);
    }
    fn copy_from(&mut self, other: &Average) {
        self.values.copy_from_slice(&other.values);
        (self.at, self.sum, self.below) = (other.at, other.sum, other.below);
    }
    #[inline]
    fn push(&mut self, x: f64) -> f64 {
        let old = core::mem::replace(&mut self.values[self.at], x);
        self.at = if self.at + 1 == self.values.len() { 0 } else { self.at + 1 };
        self.below += (x < 1.0) as i32 - (old < 1.0) as i32;
        self.sum += x - old;
        if self.below == 0 {
            self.sum = self.values.len() as f64;
            return 1.0;
        }
        (self.sum / self.values.len() as f64).min(1.0)
    }
}

/// Per sample coefficients of the release.
#[derive(Clone, Copy, Default)]
pub struct Release {
    /// Depth kept per sample.
    pub fast: f64,
    /// A second, slow stage that follows sustained reduction: attack and
    /// release steps. Zero attack turns it off.
    pub slow_attack: f64,
    pub slow_release: f64,
}

impl Envelope {
    pub fn new(look: usize, ramp: usize) -> Envelope {
        let size = (look + 2).next_power_of_two();
        let ramp = ramp.clamp(1, look + 1);
        let mut e = Envelope { look, ramp, mask: size - 1, qv: vec![0.0; size], qi: vec![0; size], qh: 0, qt: 0, env: vec![1.0; size], sum: 0.0, below: 0, depth: 0.0, slow: 0.0, n: 0, hold: 0, second: None };
        e.clear();
        e
    }
    /// An envelope that keeps a needed gain for `hold` samples before it
    /// releases, so it does not move within one wave of a low note, and reaches
    /// it in two straight runs over the last `rise` samples of the lookahead.
    pub fn held(look: usize, hold: usize, rise: usize) -> Envelope {
        let rise = rise.min(look);
        let mut e = Envelope::new(look, rise / 2 + 1);
        let size = (look + hold + 2).next_power_of_two();
        (e.mask, e.hold) = (size - 1, hold);
        (e.qv, e.qi, e.env) = (vec![0.0; size], vec![0; size], vec![1.0; size]);
        // The two runs together span exactly the rise.
        e.second = Some(Average::new(rise - rise / 2 + 1));
        e.clear();
        e
    }
    pub fn clear(&mut self) {
        self.qv.fill(0.0);
        self.qi.fill(0);
        self.qh = 0;
        self.qt = 0;
        self.env.fill(1.0);
        self.sum = self.ramp as f64;
        self.below = 0;
        self.depth = 0.0;
        self.slow = 0.0;
        self.n = 0;
        if let Some(a) = &mut self.second {
            a.clear();
        }
    }
    /// Takes over the state of an envelope of the same size, without allocating.
    pub fn copy_from(&mut self, other: &Envelope) {
        self.qv.copy_from_slice(&other.qv);
        self.qi.copy_from_slice(&other.qi);
        self.env.copy_from_slice(&other.env);
        (self.qh, self.qt, self.sum, self.below, self.depth, self.slow, self.n) = (other.qh, other.qt, other.sum, other.below, other.depth, other.slow, other.n);
        if let (Some(a), Some(b)) = (&mut self.second, &other.second) {
            a.copy_from(b);
        }
    }
    /// Takes the gain the newest sample needs and returns the gain for the
    /// sample `look` before it.
    #[inline]
    pub fn push(&mut self, need: f64, r: &Release) -> f64 {
        let m = self.mask;
        let idx = self.n;
        self.n = idx.wrapping_add(1);
        while self.qt > self.qh && self.qv[(self.qt - 1) & m] >= need {
            self.qt -= 1;
        }
        self.qv[self.qt & m] = need;
        self.qi[self.qt & m] = idx;
        self.qt += 1;
        while self.qi[self.qh & m] + self.look + self.hold < idx {
            self.qh += 1;
        }
        let want = 1.0 - self.qv[self.qh & m];
        let mut depth = want.max(self.depth * r.fast);
        if r.slow_attack > 0.0 {
            // A held envelope's second stage follows the need as it comes: fed
            // the held one, it would sit at the peaks and only ever creep back.
            let heard = if self.hold > 0 { 1.0 - need } else { want };
            let c = if heard > self.slow { r.slow_attack } else { r.slow_release };
            self.slow += c * (heard - self.slow);
            if self.slow < 1e-6 {
                self.slow = 0.0;
            }
            depth = depth.max(self.slow);
        }
        self.depth = if depth < 1e-6 { 0.0 } else { depth };
        let env = 1.0 - self.depth;
        let old = self.env[idx.wrapping_add(m + 1 - self.ramp) & m];
        if old < 1.0 {
            self.below -= 1;
        }
        if env < 1.0 {
            self.below += 1;
        }
        self.sum += env - old;
        self.env[idx & m] = env;
        let first = if self.below == 0 {
            self.sum = self.ramp as f64;
            1.0
        } else {
            (self.sum / self.ramp as f64).min(1.0)
        };
        match &mut self.second {
            Some(a) => a.push(first),
            None => first,
        }
    }
}

/// Interpolation phases and taps of the true-peak detector, as `paw:limit`.
pub const PHASES: usize = 8;
pub const TAPS: usize = 32;

/// Reconstructs the peaks between samples. The answer is for the sample
/// `lag()` back, and is only worked out when a peak above `limit` is possible.
#[derive(Clone)]
pub struct Detector {
    h: Vec<f64>,
    history: History,
    /// The most a reconstructed value can be of the largest sample.
    bound: f64,
    taps: usize,
    /// Largest sample of the running and the last pieces of 16, enough of them
    /// to cover the window.
    recent: [f64; 8],
    pieces: usize,
    count: usize,
}

impl Detector {
    /// `h` is `PHASES` rows of an even number of coefficients, at most 112.
    pub fn new(h: Vec<f64>) -> Detector {
        let taps = h.len() / PHASES;
        let bound = h.chunks(taps).map(|row| row.iter().map(|c| c.abs()).sum::<f64>()).fold(1.0, f64::max);
        Detector { h, history: History::new(taps), bound: bound * 1.000001, taps, recent: [0.0; 8], pieces: taps.div_ceil(16) + 1, count: 0 }
    }
    pub fn clear(&mut self) {
        self.history.clear();
        self.recent = [0.0; 8];
        self.count = 0;
    }
    #[inline]
    pub fn push(&mut self, x: [f64; 2]) {
        self.history.push(x);
        if self.count == 16 {
            self.recent.copy_within(0..self.pieces - 1, 1);
            self.recent[0] = 0.0;
            self.count = 0;
        }
        self.count += 1;
        self.recent[0] = self.recent[0].max(x[0].abs()).max(x[1].abs());
    }
    /// How many samples back the answers of `peaks` are.
    pub fn lag(&self) -> usize {
        self.taps / 2
    }
    /// True peak per side, or (0, 0) when it can't pass `limit`.
    #[inline]
    pub fn peaks(&self, limit: f64) -> [f64; 2] {
        self.peaks_every(limit, 1)
    }
    /// `peaks` reading every `step`th phase: at 2, four points a sample.
    #[inline]
    pub fn peaks_every(&self, limit: f64, step: usize) -> [f64; 2] {
        let most = self.recent[..self.pieces].iter().fold(0.0, |a: f64, &b| a.max(b));
        if most * self.bound <= limit {
            return [0.0; 2];
        }
        let w = self.history.window();
        // Phase 0 is the sample itself.
        let at = w[self.taps / 2 - 1];
        let mut peak = [at[0].abs(), at[1].abs()];
        for phase in (step..PHASES).step_by(step) {
            let row = &self.h[phase * self.taps..(phase + 1) * self.taps];
            let v = if self.taps > TAPS { dot_pair_long(row, w) } else { dot_pair(row, w) };
            peak[0] = peak[0].max(v[0].abs());
            peak[1] = peak[1].max(v[1].abs());
        }
        peak
    }
    /// Plain sample peak at the same position as `peaks`.
    #[inline]
    pub fn sample_peaks(&self) -> [f64; 2] {
        let w = self.history.window();
        let (a, b) = (w[self.taps / 2 - 1], w[self.taps / 2]);
        [a[0].abs().max(b[0].abs()), a[1].abs().max(b[1].abs())]
    }
}

/// A second-order filter in the form of A. Simper, "Linear trapezoidal
/// integrated state variable filter" (2013), for a pair.
#[derive(Clone, Copy, Default)]
pub struct Svf {
    a1: f64,
    a2: f64,
    a3: f64,
    m: [f64; 3],
    s: [[f64; 2]; 2],
}

impl Svf {
    fn build(g: f64, k: f64, m: [f64; 3], s: [[f64; 2]; 2]) -> Svf {
        let a1 = 1.0 / (1.0 + g * (g + k));
        Svf { a1, a2: g * a1, a3: g * g * a1, m, s }
    }
    fn g(hz: f64) -> f64 {
        tan(PI * hz.clamp(5.0, RATE * 0.45) / RATE)
    }
    /// Each `set_*` retunes and keeps the state.
    pub fn set_peak(&mut self, hz: f64, q: f64, db: f64) {
        let a = crate::math::pow(10.0, db / 40.0);
        let k = 1.0 / (q * a);
        *self = Svf::build(Svf::g(hz), k, [1.0, k * (a * a - 1.0), 0.0], self.s);
    }
    pub fn set_high_shelf(&mut self, hz: f64, db: f64) {
        let a = crate::math::pow(10.0, db / 40.0);
        let k = core::f64::consts::SQRT_2;
        *self = Svf::build(Svf::g(hz) * sqrt(a), k, [a * a, k * (1.0 - a) * a, 1.0 - a * a], self.s);
    }
    pub fn set_low_shelf(&mut self, hz: f64, db: f64) {
        let a = crate::math::pow(10.0, db / 40.0);
        let k = core::f64::consts::SQRT_2;
        *self = Svf::build(Svf::g(hz) / sqrt(a), k, [1.0, k * (a - 1.0), a * a - 1.0], self.s);
    }
    pub fn set_low_pass(&mut self, hz: f64, q: f64) {
        *self = Svf::build(Svf::g(hz), 1.0 / q, [0.0, 0.0, 1.0], self.s);
    }
    pub fn set_all_pass(&mut self, hz: f64, q: f64) {
        let k = 1.0 / q;
        *self = Svf::build(Svf::g(hz), k, [1.0, -2.0 * k, 0.0], self.s);
    }
    pub fn set_high_pass(&mut self, hz: f64, q: f64) {
        let k = 1.0 / q;
        *self = Svf::build(Svf::g(hz), k, [1.0, -k, -1.0], self.s);
    }
    pub fn clear(&mut self) {
        self.s = [[0.0; 2]; 2];
    }
    #[inline(always)]
    pub fn tick(&mut self, c: usize, x: f64) -> f64 {
        let s = &mut self.s[c];
        let v3 = x - s[1];
        let v1 = self.a1 * s[0] + self.a2 * v3;
        let v2 = s[1] + self.a2 * s[0] + self.a3 * v3;
        let (a, b) = (2.0 * v1 - s[0], 2.0 * v2 - s[1]);
        // Both at once: zeroing one alone can leave a low filter creeping.
        *s = if a.abs() < QUIET && b.abs() < QUIET { [0.0; 2] } else { [a, b] };
        self.m[0] * x + self.m[1] * v1 + self.m[2] * v2
    }
}

/// A peak follower with its own rise and fall times.
#[derive(Clone, Copy, Default)]
pub struct Follower {
    pub value: f64,
    attack: f64,
    release: f64,
}

impl Follower {
    pub fn new(attack_ms: f64, release_ms: f64) -> Follower {
        Follower { value: 0.0, attack: crate::math::time_coef(attack_ms, RATE), release: crate::math::time_coef(release_ms, RATE) }
    }
    #[inline(always)]
    pub fn tick(&mut self, x: f64) -> f64 {
        let c = if x > self.value { self.attack } else { self.release };
        self.value = flush(self.value + c * (x - self.value));
        self.value
    }
    pub fn clear(&mut self) {
        self.value = 0.0;
    }
}

/// An exact sine of a song position, for effects that must not depend on where
/// playback started.
#[inline]
pub fn turn(frame: i64, hz: f64) -> f64 {
    // Folded to a quarter turn, then a polynomial: the library's sine is slow
    // on WebAssembly.
    let p = (frame as f64 * hz / RATE) % 1.0;
    let p = if p > 0.5 { p - 1.0 } else if p < -0.5 { p + 1.0 } else { p };
    let p = if p > 0.25 { 0.5 - p } else if p < -0.25 { -0.5 - p } else { p };
    let x = 2.0 * PI * p;
    let z = x * x;
    x * (1.0 - z / 6.0 * (1.0 - z / 20.0 * (1.0 - z / 42.0 * (1.0 - z / 72.0 * (1.0 - z / 110.0 * (1.0 - z / 156.0))))))
}
