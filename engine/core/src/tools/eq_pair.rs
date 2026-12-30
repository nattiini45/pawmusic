//! Two 64-bit values worked on at once, such as left and right. In WebAssembly
//! one instruction does both; elsewhere it is two. Both give the same bits.

use core::ops::{Add, Div, Mul, Sub};

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod lanes {
    use core::arch::wasm32::*;

    #[derive(Clone, Copy)]
    pub struct Raw(v128);

    impl Raw {
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> Raw {
            Raw(f64x2(a, b))
        }
        #[inline(always)]
        pub fn get(self) -> [f64; 2] {
            [f64x2_extract_lane::<0>(self.0), f64x2_extract_lane::<1>(self.0)]
        }
        #[inline(always)]
        pub fn add(self, o: Raw) -> Raw {
            Raw(f64x2_add(self.0, o.0))
        }
        #[inline(always)]
        pub fn sub(self, o: Raw) -> Raw {
            Raw(f64x2_sub(self.0, o.0))
        }
        #[inline(always)]
        pub fn mul(self, o: Raw) -> Raw {
            Raw(f64x2_mul(self.0, o.0))
        }
        #[inline(always)]
        pub fn div(self, o: Raw) -> Raw {
            Raw(f64x2_div(self.0, o.0))
        }
        #[inline(always)]
        pub fn sqrt(self) -> Raw {
            Raw(f64x2_sqrt(self.0))
        }
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
mod lanes {
    #[derive(Clone, Copy)]
    pub struct Raw([f64; 2]);

    impl Raw {
        #[inline(always)]
        pub fn new(a: f64, b: f64) -> Raw {
            Raw([a, b])
        }
        #[inline(always)]
        pub fn get(self) -> [f64; 2] {
            self.0
        }
        #[inline(always)]
        pub fn add(self, o: Raw) -> Raw {
            Raw([self.0[0] + o.0[0], self.0[1] + o.0[1]])
        }
        #[inline(always)]
        pub fn sub(self, o: Raw) -> Raw {
            Raw([self.0[0] - o.0[0], self.0[1] - o.0[1]])
        }
        #[inline(always)]
        pub fn mul(self, o: Raw) -> Raw {
            Raw([self.0[0] * o.0[0], self.0[1] * o.0[1]])
        }
        #[inline(always)]
        pub fn div(self, o: Raw) -> Raw {
            Raw([self.0[0] / o.0[0], self.0[1] / o.0[1]])
        }
        #[inline(always)]
        pub fn sqrt(self) -> Raw {
            Raw([self.0[0].sqrt(), self.0[1].sqrt()])
        }
    }
}

#[derive(Clone, Copy)]
pub struct Pair(lanes::Raw);

impl Default for Pair {
    #[inline(always)]
    fn default() -> Pair {
        Pair::new(0.0, 0.0)
    }
}

impl Pair {
    #[inline(always)]
    pub fn new(a: f64, b: f64) -> Pair {
        Pair(lanes::Raw::new(a, b))
    }
    /// The same value on both sides.
    #[inline(always)]
    pub fn splat(a: f64) -> Pair {
        Pair::new(a, a)
    }
    #[inline(always)]
    pub fn get(self) -> [f64; 2] {
        self.0.get()
    }
    #[inline(always)]
    pub fn sqrt(self) -> Pair {
        Pair(self.0.sqrt())
    }
    #[inline(always)]
    pub fn is_zero(self) -> bool {
        let [a, b] = self.get();
        a == 0.0 && b == 0.0
    }
    /// Far below anything audible.
    #[inline(always)]
    pub fn tiny(self) -> bool {
        let [a, b] = self.get();
        a.abs() < 1e-18 && b.abs() < 1e-18
    }
}

impl Add for Pair {
    type Output = Pair;
    #[inline(always)]
    fn add(self, o: Pair) -> Pair {
        Pair(self.0.add(o.0))
    }
}

impl Sub for Pair {
    type Output = Pair;
    #[inline(always)]
    fn sub(self, o: Pair) -> Pair {
        Pair(self.0.sub(o.0))
    }
}

impl Mul for Pair {
    type Output = Pair;
    #[inline(always)]
    fn mul(self, o: Pair) -> Pair {
        Pair(self.0.mul(o.0))
    }
}

impl Div for Pair {
    type Output = Pair;
    #[inline(always)]
    fn div(self, o: Pair) -> Pair {
        Pair(self.0.div(o.0))
    }
}

impl Mul<f64> for Pair {
    type Output = Pair;
    #[inline(always)]
    fn mul(self, k: f64) -> Pair {
        Pair(self.0.mul(lanes::Raw::new(k, k)))
    }
}
