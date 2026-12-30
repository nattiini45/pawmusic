//! Small parts shared by `paw:transient`, `paw:deess`, `paw:breath` and
//! `paw:align`: two sides as one vector, the state variable filter, shelves and
//! a peak hold.
//!
//! Filters are the trapezoidal state variable filter of A. Simper, "Solving the
//! continuous SVF equations using trapezoidal integration and equivalent
//! currents", 2013, with his shelf mixes, which are exactly flat at 0 dB.

use crate::math::{flush, gain_fast, tan, PI};
use crate::tool::RATE;

pub const BUTTERWORTH: f64 = core::f64::consts::SQRT_2;

/// Both channels at once: two 64-bit numbers, one vector instruction in the
/// core's WebAssembly build. Every operation is exact IEEE arithmetic, so the
/// vector and the plain build give the same bits.
#[cfg(target_arch = "wasm32")]
mod pair {
    use core::arch::wasm32::*;

    #[derive(Clone, Copy)]
    pub struct Pair(v128);

    impl Pair {
        #[inline(always)]
        pub fn new(l: f64, r: f64) -> Pair {
            Pair(f64x2(l, r))
        }
        #[inline(always)]
        pub fn get(self) -> [f64; 2] {
            [f64x2_extract_lane::<0>(self.0), f64x2_extract_lane::<1>(self.0)]
        }
        #[inline(always)]
        pub fn add(self, o: Pair) -> Pair {
            Pair(f64x2_add(self.0, o.0))
        }
        #[inline(always)]
        pub fn sub(self, o: Pair) -> Pair {
            Pair(f64x2_sub(self.0, o.0))
        }
        #[inline(always)]
        pub fn mul(self, o: Pair) -> Pair {
            Pair(f64x2_mul(self.0, o.0))
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod pair {
    #[derive(Clone, Copy)]
    pub struct Pair([f64; 2]);

    impl Pair {
        #[inline(always)]
        pub fn new(l: f64, r: f64) -> Pair {
            Pair([l, r])
        }
        #[inline(always)]
        pub fn get(self) -> [f64; 2] {
            self.0
        }
        #[inline(always)]
        pub fn add(self, o: Pair) -> Pair {
            Pair([self.0[0] + o.0[0], self.0[1] + o.0[1]])
        }
        #[inline(always)]
        pub fn sub(self, o: Pair) -> Pair {
            Pair([self.0[0] - o.0[0], self.0[1] - o.0[1]])
        }
        #[inline(always)]
        pub fn mul(self, o: Pair) -> Pair {
            Pair([self.0[0] * o.0[0], self.0[1] * o.0[1]])
        }
    }
}

pub use pair::Pair;

impl Pair {
    #[inline(always)]
    pub fn splat(x: f64) -> Pair {
        Pair::new(x, x)
    }
    /// The louder of the two sides, as an absolute value.
    #[inline(always)]
    pub fn peak(self) -> f64 {
        let [l, r] = self.get();
        l.abs().max(r.abs())
    }
}

/// `tan(pi f / rate)`, the one number a filter needs of its frequency.
pub fn warp(hz: f64) -> f64 {
    tan(PI * (hz / RATE).clamp(1e-5, 0.49))
}

/// The coefficients of one filter, ready to run.
#[derive(Clone, Copy)]
pub struct Coef {
    a1: Pair,
    a2: Pair,
    a3: Pair,
    m0: Pair,
    m1: Pair,
    m2: Pair,
}

impl Coef {
    #[inline(always)]
    fn with(g: f64, k: f64, m0: f64, m1: f64, m2: f64) -> Coef {
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        Coef { a1: Pair::splat(a1), a2: Pair::splat(a2), a3: Pair::splat(g * a2), m0: Pair::splat(m0), m1: Pair::splat(m1), m2: Pair::splat(m2) }
    }
    /// Butterworth low pass at `warp`.
    pub fn low(g: f64) -> Coef {
        Coef::with(g, BUTTERWORTH, 0.0, 0.0, 1.0)
    }
    /// Butterworth high pass at `warp`.
    pub fn high(g: f64) -> Coef {
        Coef::with(g, BUTTERWORTH, 1.0, -BUTTERWORTH, -1.0)
    }
    /// A shelf of `db` below `warp`; exactly flat at 0 dB.
    #[inline(always)]
    pub fn low_shelf(g: f64, db: f64) -> Coef {
        let a = gain_fast(db * 0.5);
        Coef::with(g / a.sqrt(), BUTTERWORTH, 1.0, BUTTERWORTH * (a - 1.0), a * a - 1.0)
    }
    /// A shelf of `db` above `warp`; exactly flat at 0 dB.
    #[inline(always)]
    pub fn high_shelf(g: f64, db: f64) -> Coef {
        let a = gain_fast(db * 0.5);
        Coef::with(g * a.sqrt(), BUTTERWORTH, a * a, BUTTERWORTH * (1.0 - a) * a, 1.0 - a * a)
    }
}

/// The memory of one filter for both sides.
#[derive(Clone, Copy)]
pub struct Svf {
    ic1: Pair,
    ic2: Pair,
}

impl Default for Svf {
    fn default() -> Svf {
        Svf { ic1: Pair::splat(0.0), ic2: Pair::splat(0.0) }
    }
}

impl Svf {
    #[inline(always)]
    pub fn tick(&mut self, c: &Coef, x: Pair) -> Pair {
        let v3 = x.sub(self.ic2);
        let v1 = c.a1.mul(self.ic1).add(c.a2.mul(v3));
        let v2 = self.ic2.add(c.a2.mul(self.ic1)).add(c.a3.mul(v3));
        self.ic1 = v1.add(v1).sub(self.ic1);
        self.ic2 = v2.add(v2).sub(self.ic2);
        c.m0.mul(x).add(c.m1.mul(v1)).add(c.m2.mul(v2))
    }
    /// Tiny values become exact zero. Call on the grid of the song position.
    pub fn settle(&mut self) {
        let [a, b] = self.ic1.get();
        let [c, d] = self.ic2.get();
        self.ic1 = Pair::new(flush(a), flush(b));
        self.ic2 = Pair::new(flush(c), flush(d));
    }
    pub fn quiet(&self) -> bool {
        let [a, b] = self.ic1.get();
        let [c, d] = self.ic2.get();
        a == 0.0 && b == 0.0 && c == 0.0 && d == 0.0
    }
}

const BLOCKS: usize = 16;

/// Loudest absolute value of the last 16 blocks. With blocks of 1 ms that is one
/// cycle of 31 Hz from peak to peak. The caller says where a block ends, by the
/// song position, so the blocks do not depend on how long there was silence.
#[derive(Clone, Copy)]
pub struct Hold {
    blocks: [f64; BLOCKS],
    past: f64,
    now: f64,
    at: usize,
}

impl Hold {
    pub const fn new() -> Hold {
        Hold { blocks: [0.0; BLOCKS], past: 0.0, now: 0.0, at: 0 }
    }

    #[inline]
    pub fn tick(&mut self, x: f64, block_ends: bool) -> f64 {
        self.now = self.now.max(x);
        let out = self.now.max(self.past);
        if block_ends {
            self.blocks[self.at] = self.now;
            self.at = (self.at + 1) % BLOCKS;
            self.past = self.blocks.iter().fold(0.0f64, |m, &v| m.max(v));
            self.now = 0.0;
        }
        out
    }

    pub fn empty(&self) -> bool {
        self.past == 0.0 && self.now == 0.0
    }
}

/// The same filter twice in a row (a Linkwitz-Riley slope).
#[inline(always)]
pub fn twice(f: &mut [Svf; 2], c: &Coef, x: Pair) -> Pair {
    let y = f[0].tick(c, x);
    f[1].tick(c, y)
}
