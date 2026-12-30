//! Oversampling and anti-aliased waveshaping for tools that add harmonics.
//!
//! Resampling is a cascade of linear-phase FIR filters (Kaiser window, about
//! 100 dB stopband) in polyphase form, run at the low rate of each stage. The
//! stages are half-band filters except the last one down to 48 kHz, which is
//! flat to 20 kHz and closed at 24 kHz, so nothing above the band folds back
//! into it: Kaiser, "Nonrecursive digital filter design using the I0-sinh window
//! function" (1974); Crochiere and Rabiner, "Multirate Digital Signal
//! Processing" (1983). The curve itself uses first-order antiderivative
//! anti-aliasing: Parker, Zavalishin and Le Bivic, "Reducing the aliasing of
//! nonlinear waveshaping using continuous-time convolution" (DAFx 2016).
//!
//! Every filter works on one channel (`f64`) or on two at once (`F2`), with the
//! same results either way. The longest filter, the last one down, keeps its
//! samples and taps in single precision, four to a register, and adds its
//! partial sums in double.

use core::ops::{Add, Div, Mul, Sub};

use crate::math::{sin, sqrt, PI};

/// Highest factor offered.
pub const MAX: usize = 8;

/// Half lengths of the three half-band stages (48 to 96, 96 to 192, 192 to 384 kHz).
const HALF: [usize; 3] = [39, 11, 9];
/// Half length of the filter down to 48 kHz, at 96 kHz.
const LAST: usize = 77;
const BETA: f64 = 10.06;

/// What the filters work on: one channel, or two side by side.
pub trait Lane: Copy + Add<Output = Self> + Sub<Output = Self> + Mul<Output = Self> + Div<Output = Self> {
    fn splat(x: f64) -> Self;
    /// Values far below audibility become exact zero, as `math::flush` does.
    fn flush(self) -> Self;
    /// Sum of `taps[k] * (newer[K - 1 - k] + older[k])`, four at a time so the
    /// running sums do not wait for one another.
    #[inline(always)]
    fn mirrored<const K: usize>(taps: &[Self; K], newer: &[Self; K], older: &[Self; K]) -> Self {
        let [mut a, mut b, mut c, mut d] = [Self::splat(0.0); 4];
        let whole = K - K % 4;
        for ((t, n), o) in taps.as_chunks::<4>().0.iter().zip(newer.as_rchunks::<4>().1.iter().rev()).zip(older.as_chunks::<4>().0) {
            a = a + (n[3] + o[0]) * t[0];
            b = b + (n[2] + o[1]) * t[1];
            c = c + (n[1] + o[2]) * t[2];
            d = d + (n[0] + o[3]) * t[3];
        }
        let mut sum = (a + c) + (b + d);
        for k in whole..K {
            sum = sum + (newer[K - 1 - k] + older[k]) * taps[k];
        }
        sum
    }
    #[inline(always)]
    fn times(self, k: f64) -> Self {
        self * Self::splat(k)
    }
    /// A sample in single precision, as the last filter down holds it.
    type Thin: Copy;
    const NONE: Self::Thin;
    fn thin(self) -> Self::Thin;
    fn wide(x: Self::Thin) -> Self;
    /// `mirrored` on such samples, the small outer taps added first.
    fn mirrored_thin<const K: usize>(taps: &[f32; K], newer: &[Self::Thin; K], older: &[Self::Thin; K]) -> Self;
}

impl Lane for f64 {
    type Thin = f32;
    const NONE: f32 = 0.0;
    #[inline(always)]
    fn thin(self) -> f32 {
        self as f32
    }
    #[inline(always)]
    fn wide(x: f32) -> f64 {
        x as f64
    }
    #[inline(always)]
    fn mirrored_thin<const K: usize>(taps: &[f32; K], newer: &[f32; K], older: &[f32; K]) -> f64 {
        two::thin_one(taps, newer, older)
    }
    #[inline(always)]
    fn splat(x: f64) -> f64 {
        x
    }
    #[inline(always)]
    fn flush(self) -> f64 {
        crate::math::flush(self)
    }
    /// One channel keeps two of the four running sums to a register, which
    /// gives the same bits.
    #[cfg(target_arch = "wasm32")]
    #[inline(always)]
    fn mirrored<const K: usize>(taps: &[f64; K], newer: &[f64; K], older: &[f64; K]) -> f64 {
        two::mirrored_one(taps, newer, older)
    }
}

/// Two channels in one register: WebAssembly SIMD in the built core, plain
/// arithmetic in native tests. Both are IEEE operations lane by lane, so the
/// results are the same bits.
#[cfg(target_arch = "wasm32")]
mod two {
    use core::arch::wasm32::*;

    #[derive(Clone, Copy)]
    pub struct F2(v128);

    impl F2 {
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> F2 {
            F2(f64x2(a, b))
        }
        #[inline(always)]
        pub fn a(self) -> f64 {
            f64x2_extract_lane::<0>(self.0)
        }
        #[inline(always)]
        pub fn b(self) -> f64 {
            f64x2_extract_lane::<1>(self.0)
        }
        #[inline(always)]
        pub fn sqrt(self) -> F2 {
            F2(f64x2_sqrt(self.0))
        }
        #[inline(always)]
        pub fn abs(self) -> F2 {
            F2(f64x2_abs(self.0))
        }
        /// Two stored samples, read at once.
        #[inline(always)]
        pub fn widen(x: &[f32; 2]) -> F2 {
            // SAFETY: eight readable bytes, and wasm loads need no alignment.
            F2(f64x2_promote_low_f32x4(unsafe { v128_load64_zero(x.as_ptr().cast()) }))
        }
        #[inline(always)]
        pub fn min(self, o: F2) -> F2 {
            F2(f64x2_pmin(self.0, o.0))
        }
        /// The two lanes exchanged.
        #[inline(always)]
        pub fn swap(self) -> F2 {
            F2(i64x2_shuffle::<1, 0>(self.0, self.0))
        }
        /// `yes` in each lane where `self >= limit`, else `no`.
        #[inline(always)]
        pub fn pick(self, limit: f64, yes: F2, no: F2) -> F2 {
            F2(v128_bitselect(yes.0, no.0, f64x2_ge(self.0, f64x2_splat(limit))))
        }
        #[inline(always)]
        pub fn any_below(self, limit: f64) -> bool {
            v128_any_true(f64x2_lt(self.0, f64x2_splat(limit)))
        }
    }

    /// A 16-tap interpolation: `rows` holds the weights at the two table
    /// positions either side of the point, `t` lies between them, and
    /// `samples` run oldest first, so tap `k` reads `samples[15 - k]`. Worked
    /// out in single precision, which the samples and weights already are.
    #[inline(always)]
    pub fn interpolate(rows: &[f32; 32], t: f64, samples: &[f32; 16]) -> f64 {
        // SAFETY of the loads: four readable floats each, and wasm loads need
        // no alignment.
        let four = |x: &[f32]| unsafe { v128_load(x[..4].as_ptr().cast()) };
        let t = f32x4_splat(t as f32);
        let mut sum = f32x4_splat(0.0);
        for k in (0..16).step_by(4) {
            let near = four(&rows[k..]);
            let step = f32x4_sub(four(&rows[16 + k..]), near);
            let heard = four(&samples[12 - k..]);
            let heard = i32x4_shuffle::<3, 2, 1, 0>(heard, heard);
            sum = f32x4_add(sum, f32x4_mul(f32x4_add(near, f32x4_mul(t, step)), heard));
        }
        let all = halves(sum);
        f64x2_extract_lane::<0>(all) + f64x2_extract_lane::<1>(all)
    }

    /// Two `F2` in single precision.
    #[derive(Clone, Copy)]
    pub struct Four(v128);

    impl Four {
        #[inline(always)]
        pub fn splat(x: f32) -> Four {
            Four(f32x4_splat(x))
        }
        #[inline(always)]
        pub fn narrow(first: F2, second: F2) -> Four {
            Four(i64x2_shuffle::<0, 2>(f32x4_demote_f64x2_zero(first.0), f32x4_demote_f64x2_zero(second.0)))
        }
        #[inline(always)]
        pub fn widen(self) -> (F2, F2) {
            (F2(f64x2_promote_low_f32x4(self.0)), F2(f64x2_promote_low_f32x4(i64x2_shuffle::<1, 1>(self.0, self.0))))
        }
        /// The upper half of `self`, then the lower half of `next`.
        #[inline(always)]
        pub fn upper_then_lower(self, next: Four) -> Four {
            Four(i64x2_shuffle::<1, 2>(self.0, next.0))
        }
        #[inline(always)]
        pub fn times_where_negative(self, k: f32) -> Four {
            Four(v128_bitselect(f32x4_mul(self.0, f32x4_splat(k)), self.0, f32x4_lt(self.0, f32x4_splat(0.0))))
        }
        #[inline(always)]
        pub fn add(self, o: Four) -> Four {
            Four(f32x4_add(self.0, o.0))
        }
        #[inline(always)]
        pub fn sub(self, o: Four) -> Four {
            Four(f32x4_sub(self.0, o.0))
        }
        /// `yes` in each lane where `test` is below zero, else `no`.
        #[inline(always)]
        pub fn below_zero(test: Four, yes: Four, no: Four) -> Four {
            Four(v128_bitselect(yes.0, no.0, f32x4_lt(test.0, f32x4_splat(0.0))))
        }
        #[inline(always)]
        pub fn mul(self, o: Four) -> Four {
            Four(f32x4_mul(self.0, o.0))
        }
        #[inline(always)]
        pub fn div(self, o: Four) -> Four {
            Four(f32x4_div(self.0, o.0))
        }
        #[inline(always)]
        pub fn sqrt(self) -> Four {
            Four(f32x4_sqrt(self.0))
        }
        #[inline(always)]
        pub fn any_negative(self) -> bool {
            v128_any_true(f32x4_lt(self.0, f32x4_splat(0.0)))
        }
    }

    #[inline(always)]
    pub fn mirrored_one<const K: usize>(taps: &[f64; K], newer: &[f64; K], older: &[f64; K]) -> f64 {
        // SAFETY of the loads: each takes a chunk of two, and wasm loads need
        // no alignment.
        let pair = |x: &[f64]| unsafe { v128_load(x[..2].as_ptr().cast()) };
        let swapped = |x: v128| i64x2_shuffle::<1, 0>(x, x);
        let (mut low, mut high) = (f64x2_splat(0.0), f64x2_splat(0.0));
        for ((t, n), o) in taps.as_chunks::<4>().0.iter().zip(newer.as_rchunks::<4>().1.iter().rev()).zip(older.as_chunks::<4>().0) {
            low = f64x2_add(low, f64x2_mul(f64x2_add(swapped(pair(&n[2..])), pair(o)), pair(t)));
            high = f64x2_add(high, f64x2_mul(f64x2_add(swapped(pair(n)), pair(&o[2..])), pair(&t[2..])));
        }
        let both = f64x2_add(low, high);
        let mut sum = f64x2_extract_lane::<0>(both) + f64x2_extract_lane::<1>(both);
        for k in K - K % 4..K {
            sum += (newer[K - 1 - k] + older[k]) * taps[k];
        }
        sum
    }

    impl F2 {
        #[inline(always)]
        pub fn narrow(self) -> [f32; 2] {
            let v = f32x4_demote_f64x2_zero(self.0);
            [f32x4_extract_lane::<0>(v), f32x4_extract_lane::<1>(v)]
        }
    }

    /// The two lower lanes and the two upper ones, added in double precision.
    #[inline(always)]
    fn halves(x: v128) -> v128 {
        f64x2_add(f64x2_promote_low_f32x4(x), f64x2_promote_low_f32x4(i64x2_shuffle::<1, 1>(x, x)))
    }

    /// Four taps to a register.
    #[inline(always)]
    pub fn thin_one<const K: usize>(taps: &[f32; K], newer: &[f32; K], older: &[f32; K]) -> f64 {
        // SAFETY of the loads: each takes a whole chunk of four, and wasm loads
        // need no alignment.
        let four = |x: &[f32]| unsafe { v128_load(x[..4].as_ptr().cast()) };
        let whole = K - K % 4;
        let mut tail = 0.0f32;
        for k in (whole..K).rev() {
            tail += (newer[K - 1 - k] + older[k]) * taps[k];
        }
        let mut sum = f32x4_splat(0.0);
        for k in (0..whole).step_by(4).rev() {
            let near = four(&newer[K - 4 - k..]);
            let near = i32x4_shuffle::<3, 2, 1, 0>(near, near);
            sum = f32x4_add(sum, f32x4_mul(f32x4_add(near, four(&older[k..])), four(&taps[k..])));
        }
        let all = halves(sum);
        (f64x2_extract_lane::<0>(all) + f64x2_extract_lane::<1>(all)) + tail as f64
    }

    /// Two taps of both channels to a register.
    #[inline(always)]
    pub fn thin_two<const K: usize>(taps: &[f32; K], newer: &[[f32; 2]; K], older: &[[f32; 2]; K]) -> F2 {
        // SAFETY of the loads: each takes two whole frames or four taps, and
        // wasm loads need no alignment.
        let frames = |x: &[[f32; 2]]| unsafe { v128_load(x[..2].as_ptr().cast()) };
        let four = |x: &[f32]| unsafe { v128_load(x[..4].as_ptr().cast()) };
        let swapped = |x: v128| i64x2_shuffle::<1, 0>(x, x);
        let whole = K - K % 4;
        let mut tail = [0.0f32; 2];
        for k in (whole..K).rev() {
            tail[0] += (newer[K - 1 - k][0] + older[k][0]) * taps[k];
            tail[1] += (newer[K - 1 - k][1] + older[k][1]) * taps[k];
        }
        let (mut low, mut high) = (f32x4_splat(0.0), f32x4_splat(0.0));
        for k in (0..whole).step_by(4).rev() {
            let tap = four(&taps[k..]);
            let near = f32x4_add(swapped(frames(&newer[K - 2 - k..])), frames(&older[k..]));
            let far = f32x4_add(swapped(frames(&newer[K - 4 - k..])), frames(&older[k + 2..]));
            low = f32x4_add(low, f32x4_mul(near, i32x4_shuffle::<0, 0, 1, 1>(tap, tap)));
            high = f32x4_add(high, f32x4_mul(far, i32x4_shuffle::<2, 2, 3, 3>(tap, tap)));
        }
        F2(f64x2_add(f64x2_add(halves(low), halves(high)), f64x2(tail[0] as f64, tail[1] as f64)))
    }

    macro_rules! op {
        ($trait:ident, $name:ident, $wasm:ident) => {
            impl core::ops::$trait for F2 {
                type Output = F2;
                #[inline(always)]
                fn $name(self, o: F2) -> F2 {
                    F2($wasm(self.0, o.0))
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
mod two {
    #[derive(Clone, Copy)]
    pub struct F2([f64; 2]);

    impl F2 {
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> F2 {
            F2([a, b])
        }
        #[inline(always)]
        pub fn a(self) -> f64 {
            self.0[0]
        }
        #[inline(always)]
        pub fn b(self) -> f64 {
            self.0[1]
        }
        #[inline(always)]
        pub fn sqrt(self) -> F2 {
            F2(self.0.map(f64::sqrt))
        }
        #[inline(always)]
        pub fn abs(self) -> F2 {
            F2(self.0.map(f64::abs))
        }
        #[inline(always)]
        pub fn widen(x: &[f32; 2]) -> F2 {
            F2([x[0] as f64, x[1] as f64])
        }
        #[inline(always)]
        pub fn min(self, o: F2) -> F2 {
            F2(core::array::from_fn(|i| if o.0[i] < self.0[i] { o.0[i] } else { self.0[i] }))
        }
        #[inline(always)]
        pub fn swap(self) -> F2 {
            F2([self.0[1], self.0[0]])
        }
        #[inline(always)]
        pub fn pick(self, limit: f64, yes: F2, no: F2) -> F2 {
            F2(core::array::from_fn(|i| if self.0[i] >= limit { yes.0[i] } else { no.0[i] }))
        }
        #[inline(always)]
        pub fn any_below(self, limit: f64) -> bool {
            self.0.iter().any(|&v| v < limit)
        }
    }

    #[inline(always)]
    pub fn interpolate(rows: &[f32; 32], t: f64, samples: &[f32; 16]) -> f64 {
        // The four partial sums by tap number, as the lanes are.
        let t = t as f32;
        let mut sum = [0.0f32; 4];
        for k in 0..16 {
            let weight = rows[k] + t * (rows[16 + k] - rows[k]);
            sum[k % 4] += weight * samples[15 - k];
        }
        (sum[0] as f64 + sum[2] as f64) + (sum[1] as f64 + sum[3] as f64)
    }

    /// Two `F2` in single precision.
    #[derive(Clone, Copy)]
    pub struct Four([f32; 4]);

    impl Four {
        #[inline(always)]
        pub fn splat(x: f32) -> Four {
            Four([x; 4])
        }
        #[inline(always)]
        pub fn narrow(first: F2, second: F2) -> Four {
            Four([first.0[0] as f32, first.0[1] as f32, second.0[0] as f32, second.0[1] as f32])
        }
        #[inline(always)]
        pub fn widen(self) -> (F2, F2) {
            (F2([self.0[0] as f64, self.0[1] as f64]), F2([self.0[2] as f64, self.0[3] as f64]))
        }
        #[inline(always)]
        pub fn upper_then_lower(self, next: Four) -> Four {
            Four([self.0[2], self.0[3], next.0[0], next.0[1]])
        }
        #[inline(always)]
        pub fn times_where_negative(self, k: f32) -> Four {
            Four(self.0.map(|v| if v < 0.0 { v * k } else { v }))
        }
        #[inline(always)]
        pub fn add(self, o: Four) -> Four {
            Four(core::array::from_fn(|i| self.0[i] + o.0[i]))
        }
        #[inline(always)]
        pub fn sub(self, o: Four) -> Four {
            Four(core::array::from_fn(|i| self.0[i] - o.0[i]))
        }
        #[inline(always)]
        pub fn below_zero(test: Four, yes: Four, no: Four) -> Four {
            Four(core::array::from_fn(|i| if test.0[i] < 0.0 { yes.0[i] } else { no.0[i] }))
        }
        #[inline(always)]
        pub fn mul(self, o: Four) -> Four {
            Four(core::array::from_fn(|i| self.0[i] * o.0[i]))
        }
        #[inline(always)]
        pub fn div(self, o: Four) -> Four {
            Four(core::array::from_fn(|i| self.0[i] / o.0[i]))
        }
        #[inline(always)]
        pub fn sqrt(self) -> Four {
            Four(self.0.map(f32::sqrt))
        }
        #[inline(always)]
        pub fn any_negative(self) -> bool {
            self.0.iter().any(|&v| v < 0.0)
        }
    }

    impl F2 {
        #[inline(always)]
        pub fn narrow(self) -> [f32; 2] {
            [self.0[0] as f32, self.0[1] as f32]
        }
    }

    /// One channel's four partial sums, by tap number, and its tail, added as
    /// the built core adds them.
    #[inline(always)]
    fn parts<const K: usize>(taps: &[f32; K], sample: impl Fn(usize) -> f32) -> f64 {
        let whole = K - K % 4;
        let mut tail = 0.0f32;
        for k in (whole..K).rev() {
            tail += sample(k) * taps[k];
        }
        let mut sum = [0.0f32; 4];
        for k in (0..whole).step_by(4).rev() {
            for (j, sum) in sum.iter_mut().enumerate() {
                *sum += sample(k + j) * taps[k + j];
            }
        }
        ((sum[0] as f64 + sum[2] as f64) + (sum[1] as f64 + sum[3] as f64)) + tail as f64
    }

    #[inline(always)]
    pub fn thin_one<const K: usize>(taps: &[f32; K], newer: &[f32; K], older: &[f32; K]) -> f64 {
        parts(taps, |k| newer[K - 1 - k] + older[k])
    }

    #[inline(always)]
    pub fn thin_two<const K: usize>(taps: &[f32; K], newer: &[[f32; 2]; K], older: &[[f32; 2]; K]) -> F2 {
        F2(core::array::from_fn(|c| parts(taps, |k| newer[K - 1 - k][c] + older[k][c])))
    }

    macro_rules! op {
        ($trait:ident, $name:ident, $op:tt) => {
            impl core::ops::$trait for F2 {
                type Output = F2;
                #[inline(always)]
                fn $name(self, o: F2) -> F2 {
                    F2([self.0[0] $op o.0[0], self.0[1] $op o.0[1]])
                }
            }
        };
    }
    op!(Add, add, +);
    op!(Sub, sub, -);
    op!(Mul, mul, *);
    op!(Div, div, /);
}

pub use two::{interpolate, Four, F2};

impl Lane for F2 {
    type Thin = [f32; 2];
    const NONE: [f32; 2] = [0.0; 2];
    #[inline(always)]
    fn thin(self) -> [f32; 2] {
        self.narrow()
    }
    #[inline(always)]
    fn wide(x: [f32; 2]) -> F2 {
        F2::widen(&x)
    }
    #[inline(always)]
    fn mirrored_thin<const K: usize>(taps: &[f32; K], newer: &[[f32; 2]; K], older: &[[f32; 2]; K]) -> F2 {
        two::thin_two(taps, newer, older)
    }
    #[inline(always)]
    fn splat(x: f64) -> F2 {
        F2::new(x, x)
    }
    #[inline(always)]
    fn flush(self) -> F2 {
        self.abs().pick(1e-25, self, F2::splat(0.0))
    }
}

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    for k in 1..40 {
        let t = x / (2.0 * k as f64);
        term *= t * t;
        sum += term;
    }
    sum
}

/// The non-zero odd taps at 1, 3, ... m of a half-band low pass; the centre tap
/// is 0.5 and the response sums to one.
fn halfband<const K: usize>(m: usize) -> [f64; K] {
    assert_eq!(m, 2 * K - 1);
    let mut taps: [f64; K] = core::array::from_fn(|k| {
        let j = 2 * k + 1;
        let r = j as f64 / (m as f64 + 1.0);
        sin(PI * j as f64 * 0.5) / (PI * j as f64) * bessel_i0(BETA * sqrt(1.0 - r * r)) / bessel_i0(BETA)
    });
    let sum: f64 = taps.iter().sum();
    for t in &mut taps {
        *t *= 0.25 / sum;
    }
    taps
}

/// The full response of the filter down to 48 kHz: cut-off at 22 kHz.
fn lowpass(m: usize) -> Vec<f64> {
    let cut = 22_000.0 / 96_000.0;
    let mut taps: Vec<f64> = (0..=2 * m)
        .map(|k| {
            let n = k as f64 - m as f64;
            let r = n / (m as f64 + 1.0);
            let ideal = if k == m { 2.0 * cut } else { sin(2.0 * PI * cut * n) / (PI * n) };
            ideal * bessel_i0(BETA * sqrt(1.0 - r * r)) / bessel_i0(BETA)
        })
        .collect();
    let sum: f64 = taps.iter().sum();
    for t in &mut taps {
        *t /= sum;
    }
    taps
}

/// Ring of the last `N / 2` samples, written twice so a read never wraps.
#[derive(Clone)]
struct Ring<T: Copy, const N: usize> {
    buf: [T; N],
    at: usize,
}

impl<T: Copy, const N: usize> Ring<T, N> {
    fn new(silence: T) -> Self {
        Ring { buf: [silence; N], at: 0 }
    }
    #[inline(always)]
    fn push(&mut self, x: T) {
        let size = N / 2;
        self.at = if self.at == 0 { size - 1 } else { self.at - 1 };
        self.buf[self.at] = x;
        self.buf[self.at + size] = x;
    }
    /// `K` samples starting `from` samples back, newest first.
    #[inline(always)]
    fn run<const K: usize>(&self, from: usize) -> &[T; K] {
        self.buf[self.at + from..self.at + from + K].try_into().expect("inside the ring")
    }
    #[inline(always)]
    fn back(&self, n: usize) -> T {
        self.buf[self.at + n]
    }
    fn reset(&mut self, silence: T) {
        self.buf = [silence; N];
        self.at = 0;
    }
}

/// Half-band stage up. `K` taps, a ring of `2 K` samples (`N = 4 K`).
#[derive(Clone)]
struct Up<T: Lane, const K: usize, const N: usize> {
    taps: [T; K],
    ring: Ring<T, N>,
}

impl<T: Lane, const K: usize, const N: usize> Up<T, K, N> {
    fn new(m: usize) -> Self {
        Up { taps: halfband::<K>(m).map(T::splat), ring: Ring::new(T::splat(0.0)) }
    }
    #[inline(always)]
    fn tick(&mut self, x: T) -> (T, T) {
        self.ring.push(x);
        // Tap j pairs the samples (m - j) / 2 and (m + j) / 2 back.
        let sum = T::mirrored(&self.taps, self.ring.run::<K>(0), self.ring.run::<K>(K));
        (sum.times(2.0), self.ring.back(K - 1))
    }
}

/// Half-band stage down, the same sizes.
#[derive(Clone)]
struct Down<T: Lane, const K: usize, const N: usize> {
    taps: [T; K],
    even: Ring<T, N>,
    odd: Ring<T, N>,
}

impl<T: Lane, const K: usize, const N: usize> Down<T, K, N> {
    fn new(m: usize) -> Self {
        Down { taps: halfband::<K>(m).map(T::splat), even: Ring::new(T::splat(0.0)), odd: Ring::new(T::splat(0.0)) }
    }
    #[inline(always)]
    fn tick(&mut self, a: T, b: T) -> T {
        self.even.push(a);
        let sum = T::mirrored(&self.taps, self.even.run::<K>(0), self.even.run::<K>(K));
        // The centre tap reads the odd sample m steps back at the high rate.
        let out = sum + self.odd.back(K - 1).times(0.5);
        self.odd.push(b);
        out
    }
    fn reset(&mut self) {
        self.even.reset(T::splat(0.0));
        self.odd.reset(T::splat(0.0));
    }
}

/// Two samples at 96 kHz become one at 48 kHz.
#[derive(Clone)]
struct Last<T: Lane> {
    centre: f64,
    /// The half past the centre; the response is symmetric.
    taps: [f32; LAST],
    ring: Ring<T::Thin, { 4 * LAST + 2 }>,
}

impl<T: Lane> Last<T> {
    fn new() -> Self {
        let all = lowpass(LAST);
        Last { centre: all[LAST], taps: core::array::from_fn(|k| all[LAST + 1 + k] as f32), ring: Ring::new(T::NONE) }
    }
    #[inline(always)]
    fn tick(&mut self, a: T, b: T) -> T {
        self.ring.push(a.thin());
        let sum = T::mirrored_thin(&self.taps, self.ring.run::<LAST>(0), self.ring.run::<LAST>(LAST + 1));
        let out = T::wide(self.ring.back(LAST)).times(self.centre) + sum;
        self.ring.push(b.thin());
        out
    }
}

/// Four or eight times.
fn stages(factor: usize) -> usize {
    if factor == 4 { 2 } else { 3 }
}

/// Delay up and down again, in samples at the high rate.
fn round_trip(factor: usize) -> usize {
    let n = stages(factor);
    let up: usize = (0..n).map(|s| HALF[s] << (n - 1 - s)).sum();
    // The way down differs only in its last filter.
    2 * up + ((LAST - HALF[0]) << (n - 1))
}

/// The delay, in samples at 48 kHz, of going up, shaping with `Shaper` and
/// coming down again. `Downsampler` pads its side so this is a whole number.
pub fn latency(factor: usize) -> usize {
    (round_trip(factor) + 1).div_ceil(factor)
}

/// One channel going up, or two.
#[derive(Clone)]
pub struct Upsampler<T: Lane = f64> {
    first: Up<T, 20, 80>,
    second: Up<T, 6, 24>,
    third: Up<T, 5, 20>,
    factor: usize,
}

impl<T: Lane> Upsampler<T> {
    pub fn new(factor: usize) -> Self {
        Upsampler { first: Up::new(HALF[0]), second: Up::new(HALF[1]), third: Up::new(HALF[2]), factor }
    }
    /// One input sample becomes `factor` samples at the start of `out`.
    #[inline]
    pub fn tick(&mut self, x: T, out: &mut [T; MAX]) {
        let (a, b) = self.first.tick(x);
        let (p, q) = self.second.tick(a);
        let (r, s) = self.second.tick(b);
        if self.factor == 4 {
            out[..4].copy_from_slice(&[p, q, r, s]);
            return;
        }
        for (i, v) in [p, q, r, s].into_iter().enumerate() {
            (out[2 * i], out[2 * i + 1]) = self.third.tick(v);
        }
    }
    pub fn reset(&mut self) {
        self.first.ring.reset(T::splat(0.0));
        self.second.ring.reset(T::splat(0.0));
        self.third.ring.reset(T::splat(0.0));
    }
}

/// One channel coming down, or two.
#[derive(Clone)]
pub struct Downsampler<T: Lane = f64> {
    third: Down<T, 5, 20>,
    second: Down<T, 6, 24>,
    last: Last<T>,
    pad: [T; MAX],
    pads: usize,
    at: usize,
    factor: usize,
}

impl<T: Lane> Downsampler<T> {
    pub fn new(factor: usize) -> Self {
        let pads = latency(factor) * factor - round_trip(factor) - 1;
        assert!(pads <= MAX);
        Downsampler { third: Down::new(HALF[2]), second: Down::new(HALF[1]), last: Last::new(), pad: [T::splat(0.0); MAX], pads, at: 0, factor }
    }
    /// `factor` samples at the start of `x` become one.
    #[inline]
    pub fn tick(&mut self, x: &mut [T; MAX]) -> T {
        if self.pads > 0 {
            for v in x.iter_mut().take(self.factor) {
                core::mem::swap(v, &mut self.pad[self.at]);
                self.at += 1;
                if self.at == self.pads {
                    self.at = 0;
                }
            }
        }
        if self.factor == MAX {
            for i in 0..4 {
                x[i] = self.third.tick(x[2 * i], x[2 * i + 1]);
            }
        }
        for i in 0..2 {
            x[i] = self.second.tick(x[2 * i], x[2 * i + 1]);
        }
        self.last.tick(x[0], x[1])
    }
    pub fn reset(&mut self) {
        self.third.reset();
        self.second.reset();
        self.last.ring.reset(T::NONE);
        self.pad = [T::splat(0.0); MAX];
        self.at = 0;
    }
}

/// A memoryless curve with its antiderivative, both zero at zero.
pub trait Curve {
    fn value(&self, x: f64) -> f64;
    fn integral(&self, x: f64) -> f64;
    /// Anti-aliases a run of samples of two channels in place, given the samples
    /// before them, and returns the last inputs.
    #[inline(always)]
    fn run(&self, last: F2, xs: &mut [F2]) -> F2 {
        run_each(self, last, xs)
    }
}

/// The plain way: one channel after the other, through `integral`.
#[inline(always)]
pub fn run_each(curve: &(impl Curve + ?Sized), last: F2, xs: &mut [F2]) -> F2 {
    let mut was = [last.a(), last.b()];
    let mut area = was.map(|x| curve.integral(x));
    for v in xs {
        let mut out = [v.a(), v.b()];
        for c in 0..2 {
            let x = out[c];
            let d = x - was[c];
            let next = curve.integral(x);
            out[c] = if d.abs() > 1e-3 { (next - area[c]) / d } else { curve.value((x + was[c]) * 0.5) };
            was[c] = x;
            area[c] = next;
        }
        *v = F2::new(out[0], out[1]);
    }
    F2::new(was[0], was[1])
}

/// `x / sqrt(1 + x^2)`, its negative side bent `1 / inv_low` times sooner,
/// anti-aliased two channels at a time. Between two samples on the same side the
/// step is exactly `(x + last) / (r + r_last)`: no small difference to divide,
/// so single precision is exact enough (error under -130 dB) and four fit in a
/// register. Across zero the area is `x^2 / (r + 1)` on either side, which has
/// no small difference in it either. `xs` holds an even number of samples.
#[inline(always)]
pub fn run_root(inv_low: f64, last: F2, xs: &mut [F2]) -> F2 {
    let low = inv_low as f32;
    let one = Four::splat(1.0);
    let root = |x: Four| {
        let u = x.times_where_negative(low);
        u.mul(u).add(one).sqrt()
    };
    // The sample before is kept in the upper half.
    let mut was = Four::narrow(last, last);
    let mut before = root(was);
    let mut tail = last;
    let (pairs, _) = xs.as_chunks_mut::<2>();
    for pair in pairs {
        let x = Four::narrow(pair[0], pair[1]);
        let r = root(x);
        let (x_was, r_was) = (was.upper_then_lower(x), before.upper_then_lower(r));
        let mut y = x.add(x_was).div(r.add(r_was));
        // With uneven sides, a step across zero goes by the areas.
        let across = x.mul(x_was);
        if inv_low != 1.0 && across.any_negative() {
            let area = x.mul(x).div(r.add(one));
            let area_was = x_was.mul(x_was).div(r_was.add(one));
            y = Four::below_zero(across, area.sub(area_was).div(x.sub(x_was)), y);
        }
        tail = pair[1];
        (pair[0], pair[1]) = y.widen();
        was = x;
        before = r;
    }
    tail
}

/// First-order antiderivative anti-aliasing of one curve on two channels. It
/// holds only the last inputs, so a curve can rest and start again without a step.
#[derive(Clone, Copy)]
pub struct Shaper {
    last: F2,
}

impl Default for Shaper {
    fn default() -> Shaper {
        Shaper { last: F2::splat(0.0) }
    }
}

impl Shaper {
    #[inline(always)]
    pub fn run<C: Curve>(&mut self, curve: &C, xs: &mut [F2]) {
        self.last = curve.run(self.last, xs).flush();
    }
    /// Follows the input of a curve that is not being computed.
    #[inline(always)]
    pub fn skip(&mut self, x: F2) {
        self.last = x.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Straight;
    impl Curve for Straight {
        fn value(&self, x: f64) -> f64 {
            x
        }
        fn integral(&self, x: f64) -> f64 {
            x * x * 0.5
        }
    }

    fn tone(n: i64) -> f64 {
        sin(2.0 * PI * 997.0 * n as f64 / 48000.0)
    }

    /// Up, a straight line and down again gives the input, later by `latency`.
    fn worst(factor: usize, shift: usize) -> f64 {
        let (mut up, mut down, mut shape) = (Upsampler::<F2>::new(factor), Downsampler::<F2>::new(factor), Shaper::default());
        let mut worst: f64 = 0.0;
        for n in 0..4800i64 {
            let mut x = [F2::splat(0.0); MAX];
            up.tick(F2::splat(tone(n)), &mut x);
            shape.run(&Straight, &mut x[..factor]);
            let y = down.tick(&mut x).a();
            if n > 1000 {
                worst = worst.max((y - tone(n - shift as i64)).abs());
            }
        }
        worst
    }

    #[test]
    fn the_round_trip_is_as_late_as_reported() {
        assert_eq!(latency(8), crate::tools::drive::LATENCY);
        for factor in [4, 8] {
            // Off by half a sample of the high rate at most, never a whole one at 48 kHz.
            let half = PI * 997.0 / 48000.0 / factor as f64;
            assert!(worst(factor, latency(factor)) < half * 1.05, "{factor}x: {}", worst(factor, latency(factor)));
            assert!(worst(factor, latency(factor) + 1) > 0.1, "{factor}x: a delay off by one passes");
        }
    }

    #[test]
    fn the_last_filter_down_stays_120_db_under_full_scale_of_double_precision() {
        let all = lowpass(LAST);
        let taps: [f64; LAST] = core::array::from_fn(|k| all[LAST + 1 + k]);
        let mut double: Ring<f64, { 4 * LAST + 2 }> = Ring::new(0.0);
        let mut last = Last::<f64>::new();
        let mut seed = 1u32;
        let mut noise = || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as f64 / 2_147_483_648.0 - 1.0
        };
        let mut worst: f64 = 0.0;
        for _ in 0..48_000 {
            let (a, b) = (noise(), noise());
            double.push(a);
            let want = double.back(LAST) * all[LAST] + f64::mirrored(&taps, double.run::<LAST>(0), double.run::<LAST>(LAST + 1));
            double.push(b);
            worst = worst.max((last.tick(a, b) - want).abs());
        }
        assert!(worst > 0.0, "the reference is the code under test");
        assert!(worst < 1e-6, "{worst:e} of full scale");
    }

    #[test]
    fn delay_line_interpolation_stays_120_db_under_full_scale_of_double_precision() {
        let table = crate::tools::reverb::space::sinc_table();
        let mut seed = 1u32;
        let mut noise = || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as f64 / 2_147_483_648.0 - 1.0
        };
        let mut worst: f64 = 0.0;
        for n in 0..100_000usize {
            let p = n % 256;
            let rows: &[f32; 32] = table[p * 16..(p + 2) * 16].try_into().expect("two rows");
            let t = noise() * 0.5 + 0.5;
            let samples: [f32; 16] = core::array::from_fn(|_| noise() as f32);
            let want: f64 = (0..16).map(|k| (rows[k] as f64 + t * (rows[16 + k] - rows[k]) as f64) * samples[15 - k] as f64).sum();
            worst = worst.max((interpolate(rows, t, &samples) - want).abs());
        }
        assert!(worst > 0.0, "the reference is the code under test");
        assert!(worst < 1e-6, "{worst:e} of full scale");
    }

    #[test]
    fn two_channels_at_once_give_what_each_gives_alone() {
        for factor in [4, 8] {
            let mut pair = (Upsampler::<F2>::new(factor), Downsampler::<F2>::new(factor));
            let mut alone = [(Upsampler::<f64>::new(factor), Downsampler::<f64>::new(factor)), (Upsampler::new(factor), Downsampler::new(factor))];
            for n in 0..2000i64 {
                let x = [tone(n), tone(3 * n + 5) * 0.4];
                let mut up = [F2::splat(0.0); MAX];
                pair.0.tick(F2::new(x[0], x[1]), &mut up);
                let y = pair.1.tick(&mut up);
                for (c, one) in alone.iter_mut().enumerate() {
                    let mut up = [0.0; MAX];
                    one.0.tick(x[c], &mut up);
                    let z = one.1.tick(&mut up);
                    assert_eq!(z.to_bits(), [y.a(), y.b()][c].to_bits(), "{factor}x, channel {c}, sample {n}");
                }
            }
        }
    }
}
