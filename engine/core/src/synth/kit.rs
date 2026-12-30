//! The drum kit, made from sine sweeps, filtered noise and, for the big kit, a stack of squares for the metal.
//! A hit sounds its whole length whatever the length of its note.

use super::filter::{Band, Fall};
use super::wave::{self, SIZE};
use super::{hz, wrap, Dice, RATE};
use crate::math::{cos, exp, pow, sin, sqrt, PI};
use crate::tools::multiband::crossover::fft::Fft;

const TOUCH: usize = 0;
const CLASSIC: usize = 1;
const BIG: usize = 2;
/// The squares of the metal, in Hz.
const METAL: [f64; 6] = [205.3 * 1.9, 304.4 * 1.9, 369.6 * 1.9, 522.7 * 1.9, 540.0 * 1.9, 800.0 * 1.9];
/// The high-pass corner of the metal of a closed hat, an open hat and a crash.
const METAL_FROM: [f64; 3] = [7000.0, 6500.0, 4000.0];

#[derive(Clone, Copy, Default, PartialEq)]
enum Drum {
    #[default]
    Kick,
    Snare,
    Clap,
    Hat,
    Open,
    Crash,
    Tom,
}

fn drum(pitch: u8) -> Drum {
    match pitch {
        35 | 36 => Drum::Kick,
        38 | 40 => Drum::Snare,
        39 => Drum::Clap,
        42 | 44 => Drum::Hat,
        46 => Drum::Open,
        49 | 57 => Drum::Crash,
        _ => Drum::Tom,
    }
}

pub(crate) struct Kit {
    style: usize,
    seed: u32,
    /// The squares and the measured strength of the metal through each of its three filters.
    squares: Vec<Vec<f32>>,
    metal: [Band; 3],
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Voice {
    drum: Drum,
    n: u32,
    len: u32,
    fade_out: u32,
    /// Samples left of the fade of an open hat that a closed one stops.
    choked: u32,
    bright: f64,
    tom: f64,
    bands: [Band; 2],
    metal: Band,
    phases: [f64; 6],
    falls: [Fall; 4],
    noise: Option<Dice>,
    spare: Option<f64>,
    gain: f64,
    left: f64,
    right: f64,
}

/// How long a closed hat takes to stop an open one.
const CHOKE: u32 = 288;

impl Voice {
    fn gauss(&mut self) -> f64 {
        if let Some(x) = self.spare.take() {
            return x;
        }
        let Some(dice) = self.noise.as_mut() else { return 0.0 };
        let r = sqrt(-2.0 * libm::log(1.0 - dice.next()));
        let turn = 2.0 * PI * dice.next();
        self.spare = Some(r * sin(turn));
        r * cos(turn)
    }

    pub(crate) fn choke(&mut self) {
        if self.choked == 0 {
            self.choked = CHOKE;
        }
    }
}

impl Kit {
    pub(crate) fn new(style: usize, seed: u32) -> Kit {
        let mut kit = Kit { style, seed, squares: Vec::new(), metal: [Band::default(); 3] };
        if style == BIG {
            kit.squares = wave::squares(&Fft::new(SIZE));
            for (band, from) in kit.metal.iter_mut().zip(METAL_FROM) {
                let mut probe = Band::new(4, from, 16000.0);
                let mut phases = [0.0; 6];
                let mut energy = 0.0;
                for _ in 0..4800 {
                    let y = probe.step(stack(&kit.squares, &mut phases));
                    energy += y * y;
                }
                *band = Band::new(4, from, 16000.0);
                band.norm = 1.0 / (sqrt(energy / 4800.0) + 1e-12);
            }
        }
        kit
    }

    pub(crate) fn open_hat(pitch: u8) -> bool {
        drum(pitch) == Drum::Open
    }

    pub(crate) fn chokes(&self, pitch: u8) -> bool {
        self.style != CLASSIC && drum(pitch) == Drum::Hat
    }

    pub(crate) fn voice(&self, pitch: u8, velocity: f32, variation: u32) -> Voice {
        let kind = drum(pitch);
        let v = f64::from(velocity) / 127.0;
        let big = self.style == BIG;
        let seconds = match (kind, big) {
            (Drum::Kick, true) => 0.5,
            (Drum::Snare, true) => 0.4,
            (Drum::Open, true) => 0.8,
            (Drum::Crash, true) => 1.6,
            (Drum::Open | Drum::Crash, false) => 0.65,
            _ => 0.35,
        };
        let bright = match self.style {
            TOUCH => 0.25 + 0.75 * pow(v, 1.5),
            BIG => 0.3 + 0.7 * pow(v, 1.5),
            _ => 1.0,
        };
        let pan = match pitch {
            35 | 36 => 0.0,
            38 | 40 => 0.05,
            39 => -0.08,
            42 | 44 => 0.22,
            46 | 57 => 0.25,
            49 => -0.25,
            _ => (f64::from(pitch % 5) - 2.0) * 0.15,
        };
        let theta = (pan + 1.0) * PI / 4.0;
        let key = [self.seed, u32::from(pitch), if self.style == CLASSIC { 0 } else { variation }];
        let mut x = Voice {
            drum: kind,
            len: (seconds * RATE) as u32,
            fade_out: ((if big { 0.03 } else { 0.02 }) * RATE) as u32,
            bright,
            noise: Some(Dice::new(&key)),
            gain: pow(v, 1.3) * 0.65,
            left: cos(theta) * sqrt(2.0),
            right: sin(theta) * sqrt(2.0),
            ..Voice::default()
        };
        let one = |lo: f64, hi: f64| Band::new(2, lo, hi);
        // The decays of the parts of each drum, per second, in the order `run` reads them.
        let falls: [f64; 4] = if big {
            match kind {
                Drum::Kick => [7.0, 220.0, 34.0, 0.0],
                Drum::Snare => [20.0, 30.0, 13.0, 60.0],
                Drum::Clap => [6.0, 0.0, 0.0, 0.0],
                Drum::Hat => [70.0 - 25.0 * v, 0.0, 0.0, 0.0],
                Drum::Open => [6.0, 0.0, 0.0, 0.0],
                Drum::Crash => [2.6, 30.0, 0.0, 0.0],
                Drum::Tom => [8.0, 60.0, 30.0, 0.0],
            }
        } else {
            match kind {
                Drum::Kick => [8.5, 26.0, 140.0, 72.0],
                Drum::Snare => [18.0, 15.0, 65.0, 0.0],
                Drum::Clap => [12.0, 0.0, 0.0, 0.0],
                Drum::Hat => [if self.style == TOUCH { 55.0 - 16.0 * v } else { 42.0 }, 0.0, 0.0, 0.0],
                Drum::Open => [8.0, 0.0, 0.0, 0.0],
                Drum::Crash => [4.0, 0.0, 0.0, 0.0],
                Drum::Tom => [12.0, 40.0, 0.0, 0.0],
            }
        };
        x.falls = falls.map(Fall::new);
        match (kind, big) {
            (Drum::Kick, false) => x.bands[0] = one(1800.0, 4500.0),
            (Drum::Kick, true) => x.bands[0] = one(2000.0, 7000.0),
            (Drum::Snare, false) => x.bands[0] = one(900.0, 2500.0 + 7000.0 * bright),
            (Drum::Snare, true) => x.bands = [one(1200.0, 4000.0 + 9000.0 * bright), one(4000.0, 12000.0)],
            (Drum::Clap, false) => x.bands[0] = one(1000.0, 6000.0),
            (Drum::Clap, true) => x.bands[0] = one(900.0, 7000.0),
            (Drum::Hat, false) => x.bands[0] = one(6200.0, 9000.0 + 5500.0 * bright),
            (Drum::Hat, true) => (x.bands[0], x.metal) = (one(8000.0, 8000.0 + 8000.0 * bright), self.metal[0]),
            (Drum::Open | Drum::Crash, false) => x.bands[0] = one(4800.0, 8000.0 + 6000.0 * bright),
            (Drum::Open, true) => (x.bands[0], x.metal) = (one(7000.0, 9000.0 + 7000.0 * bright), self.metal[1]),
            (Drum::Crash, true) => (x.bands[0], x.metal) = (one(3500.0, 9000.0 + 7000.0 * bright), self.metal[2]),
            (Drum::Tom, big) => {
                x.tom = hz(pitch.clamp(36, 72)) * if big { 1.15 } else { 1.4 };
                if big {
                    x.bands[0] = one(800.0, 6000.0);
                }
            }
        }
        x
    }

    /// The next sample of a hit, or nothing once it is over.
    #[inline]
    pub(crate) fn run(&self, x: &mut Voice) -> Option<[f64; 2]> {
        if x.n >= x.len || (x.choked == 1) {
            return None;
        }
        let u = f64::from(x.n) / RATE;
        let tau = 2.0 * PI;
        let big = self.style == BIG;
        let mut y = match (x.drum, big) {
            (Drum::Kick, false) => {
                let w = x.gauss();
                let sweep = 48.0 * u + 1.25 * (1.0 - x.falls[3].tick());
                sin(tau * sweep) * x.falls[0].tick() + 0.25 * sin(tau * 98.0 * u) * x.falls[1].tick() + 0.20 * x.bright * x.bands[0].run(w) * x.falls[2].tick()
            }
            (Drum::Kick, true) => {
                let w = x.gauss();
                let body = sin(tau * (50.0 * u + 120.0 / 34.0 * (1.0 - x.falls[2].tick()))) * x.falls[0].tick();
                1.05 * (libm::tanh(1.6 * body) / libm::tanh(1.6) + 0.22 * x.bright * x.bands[0].run(w) * x.falls[1].tick())
            }
            (Drum::Snare, false) => {
                let w = x.gauss();
                let sweep = 185.0 * u + 0.45 * (1.0 - x.falls[2].tick());
                0.75 * sin(tau * sweep) * x.falls[0].tick() + 0.65 * x.bands[0].run(w) * x.falls[1].tick()
            }
            (Drum::Snare, true) => {
                let w = x.gauss();
                let body = sin(tau * (180.0 * u + 70.0 / 45.0 * (1.0 - exp(-45.0 * u)))) * x.falls[0].tick();
                let ring = sin(tau * 331.0 * u) * x.falls[1].tick();
                0.6 * body + 0.3 * ring + 0.55 * x.bands[0].run(w) * x.falls[2].tick() + 0.25 * x.bright * x.bands[1].run(w) * x.falls[3].tick()
            }
            (Drum::Clap, false) => {
                let w = x.gauss();
                let bursts: f64 = [0.0, 0.011, 0.022, 0.036].iter().map(|&t| exp(-90.0 * (u - t).abs())).sum();
                0.7 * x.bands[0].run(w) * bursts * x.falls[0].tick()
            }
            (Drum::Clap, true) => {
                let w = x.gauss();
                let mut bursts: f64 = [0.0, 0.010, 0.021, 0.032].iter().map(|&t| exp(-130.0 * (u - t).abs())).sum();
                if u >= 0.032 {
                    bursts += 1.2 * exp(-14.0 * (u - 0.032));
                }
                0.55 * x.bands[0].run(w) * bursts * x.falls[0].tick()
            }
            (Drum::Hat | Drum::Open | Drum::Crash, false) => {
                let w = x.gauss();
                x.bands[0].run(w) * x.falls[0].tick()
            }
            (Drum::Hat | Drum::Open | Drum::Crash, true) => {
                let w = x.gauss();
                let noise = x.bands[0].run(w);
                let metal = x.metal.run(stack(&self.squares, &mut x.phases));
                match x.drum {
                    Drum::Crash => (0.45 * metal + 0.75 * noise) * (x.falls[0].tick() + 0.6 * x.falls[1].tick()),
                    _ => (0.6 * metal + 0.45 * noise) * x.falls[0].tick(),
                }
            }
            (Drum::Tom, false) => sin(tau * (x.tom * u + 0.6 * (1.0 - x.falls[1].tick()))) * x.falls[0].tick(),
            (Drum::Tom, true) => {
                let w = x.gauss();
                let sweep = x.tom * u + 0.5 * x.tom / 30.0 * (1.0 - x.falls[2].tick());
                sin(tau * sweep) * x.falls[0].tick() + 0.15 * x.bright * x.bands[0].run(w) * x.falls[1].tick()
            }
        };
        // Half a millisecond in and the last 20 or 30 ms out, along a squared sine.
        let fade_in = 24;
        if x.n < fade_in {
            let s = sin(f64::from(x.n) / f64::from(fade_in - 1) * PI / 2.0);
            y *= s * s;
        }
        let left = x.len - 1 - x.n;
        if left < x.fade_out {
            let s = sin(f64::from(left) / f64::from(x.fade_out - 1) * PI / 2.0);
            y *= s * s;
        }
        if x.choked > 0 {
            x.choked -= 1;
            y *= f64::from(x.choked) / f64::from(CHOKE);
        }
        x.n += 1;
        let y = y * x.gain;
        Some([y * x.left, y * x.right])
    }
}

/// One sample of the six squares together.
fn stack(squares: &[Vec<f32>], phases: &mut [f64; 6]) -> f64 {
    let mut sum = 0.0;
    for (phase, f) in phases.iter_mut().zip(METAL) {
        let (level, toward) = wave::level_of(f);
        let a = wave::read(&squares[level], *phase);
        sum += a + toward * (wave::read(&squares[level + 1], *phase) - a);
        *phase = wrap(*phase + f / RATE);
    }
    sum
}
