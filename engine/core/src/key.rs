//! Key buses: the weighted sources of one key input, combined, and optionally
//! limited to a band (fourth-order Butterworth edges).

use crate::graph::BLOCK;
use crate::math::{db_to_lin, flush, tan, PI};
use crate::session::Combine;
use crate::tool::RATE;

#[derive(Clone, Copy, Default)]
struct Svf {
    a1: f64,
    a2: f64,
    a3: f64,
    k: f64,
    s: [[f64; 2]; 2],
}

impl Svf {
    fn new(f: f64, q: f64) -> Svf {
        let g = tan(PI * f.min(RATE * 0.45) / RATE);
        let k = 1.0 / q;
        let a1 = 1.0 / (1.0 + g * (g + k));
        Svf { a1, a2: g * a1, a3: g * g * a1, k, s: Default::default() }
    }
    /// Returns (low pass, high pass).
    #[inline(always)]
    fn tick(&mut self, c: usize, x: f64) -> (f64, f64) {
        let s = &mut self.s[c];
        let v3 = x - s[1];
        let v1 = self.a1 * s[0] + self.a2 * v3;
        let v2 = s[1] + self.a2 * s[0] + self.a3 * v3;
        s[0] = flush(2.0 * v1 - s[0]);
        s[1] = flush(2.0 * v2 - s[1]);
        (v2, x - self.k * v1 - v2)
    }
}

pub struct KeyMix {
    gains: Vec<f64>,
    combine: Combine,
    high: Option<[Svf; 2]>,
    low: Option<[Svf; 2]>,
}

const Q: [f64; 2] = [0.541196100146197, 1.306562964876377];

impl KeyMix {
    pub fn new(gains_db: &[f64], combine: Combine, lo_hz: Option<f64>, hi_hz: Option<f64>) -> KeyMix {
        let sections = |f: f64| [Svf::new(f, Q[0]), Svf::new(f, Q[1])];
        KeyMix { gains: gains_db.iter().map(|&g| db_to_lin(g)).collect(), combine, high: lo_hz.map(sections), low: hi_hz.map(sections) }
    }
    pub fn reset(&mut self) {
        for f in self.high.iter_mut().chain(self.low.iter_mut()) {
            for s in f.iter_mut() {
                s.s = Default::default();
            }
        }
    }
    /// `inputs` are the delay-matched sources, in the order of the gains.
    pub fn run(&mut self, inputs: &[[f32; 2 * BLOCK]], out: &mut [f32; 2 * BLOCK]) {
        for c in 0..2 {
            for i in 0..BLOCK {
                let k = c * BLOCK + i;
                let mut v = 0.0f64;
                for (j, src) in inputs.iter().enumerate() {
                    let x = src[k] as f64 * self.gains[j];
                    match self.combine {
                        Combine::Sum => v += x,
                        Combine::Max => {
                            if x.abs() > v.abs() {
                                v = x;
                            }
                        }
                    }
                }
                if let Some(f) = &mut self.high {
                    for s in f.iter_mut() {
                        v = s.tick(c, v).1;
                    }
                }
                if let Some(f) = &mut self.low {
                    for s in f.iter_mut() {
                        v = s.tick(c, v).0;
                    }
                }
                out[k] = v as f32;
            }
        }
    }
}
