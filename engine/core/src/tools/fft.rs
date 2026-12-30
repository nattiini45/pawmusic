//! A radix-2 complex FFT (Cooley and Tukey, 1965) in single precision, with its
//! tables made once. The butterflies of a stage sit next to each other, so the
//! build turns them into four-wide vector operations.

use crate::math::{cos, sin, PI};

#[derive(Clone)]
pub struct Fft {
    n: usize,
    /// Twiddles of every stage with four or more butterflies, one after another.
    cos: Vec<f32>,
    sin: Vec<f32>,
    swap: Vec<(u32, u32)>,
}

impl Fft {
    pub fn new(n: usize) -> Fft {
        debug_assert!(n.is_power_of_two() && n >= 8);
        let bits = n.trailing_zeros();
        let swap = (0..n as u32).filter_map(|i| {
            let j = i.reverse_bits() >> (32 - bits);
            (i < j).then_some((i, j))
        });
        let (mut c, mut s) = (Vec::with_capacity(n), Vec::with_capacity(n));
        let mut half = 4;
        while half < n {
            for k in 0..half {
                let angle = PI * k as f64 / half as f64;
                c.push(cos(angle) as f32);
                s.push(sin(angle) as f32);
            }
            half *= 2;
        }
        Fft { n, cos: c, sin: s, swap: swap.collect() }
    }

    /// Forward, in place. The inverse is this with the two parts swapped, then
    /// divided by the length.
    pub fn run(&self, re: &mut [f32], im: &mut [f32]) {
        for step in 0..self.steps() {
            self.step(re, im, step);
        }
    }

    /// Pieces `run` can be worked in, one after another.
    pub fn steps(&self) -> usize {
        self.n.trailing_zeros() as usize - 1
    }

    /// One piece of `run`: the first orders the input and works the two stages
    /// that need no multiplications, each later one is a stage.
    pub fn step(&self, re: &mut [f32], im: &mut [f32], step: usize) {
        let n = self.n;
        let (re, im) = (&mut re[..n], &mut im[..n]);
        if step == 0 {
            for &(i, j) in &self.swap {
                re.swap(i as usize, j as usize);
                im.swap(i as usize, j as usize);
            }
            for (r, i) in re.chunks_exact_mut(4).zip(im.chunks_exact_mut(4)) {
                let (a, b, c, d) = (r[0] + r[1], r[0] - r[1], r[2] + r[3], r[2] - r[3]);
                let (e, f, g, h) = (i[0] + i[1], i[0] - i[1], i[2] + i[3], i[2] - i[3]);
                (r[0], r[1], r[2], r[3]) = (a + c, b + h, a - c, b - h);
                (i[0], i[1], i[2], i[3]) = (e + g, f - d, e - g, f + d);
            }
            return;
        }
        let half = 4 << (step - 1);
        let from = half - 4;
        let (cs, sn) = (&self.cos[from..from + half], &self.sin[from..from + half]);
        for (r, i) in re.chunks_exact_mut(2 * half).zip(im.chunks_exact_mut(2 * half)) {
            let (ra, rb) = r.split_at_mut(half);
            let (ia, ib) = i.split_at_mut(half);
            for ((((a, b), (p, q)), &c), &s) in ra.iter_mut().zip(rb).zip(ia.iter_mut().zip(ib)).zip(cs).zip(sn) {
                let tr = *b * c + *q * s;
                let ti = *q * c - *b * s;
                *b = *a - tr;
                *q = *p - ti;
                *a += tr;
                *p += ti;
            }
        }
    }

    /// The inverse, in place.
    pub fn back(&self, re: &mut [f32], im: &mut [f32]) {
        self.run(im, re);
        let k = 1.0 / self.n as f32;
        for v in re[..self.n].iter_mut().chain(im[..self.n].iter_mut()) {
            *v *= k;
        }
    }
}
