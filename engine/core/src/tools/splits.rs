//! Places split points in the quiet places of the whole song.
//!
//! During the measuring pass a row of band passes writes what each range holds
//! into the tool's stored analysis (one lane each). On replay, the average over
//! the whole song is read once and every split moves to the quietest place near
//! its even spacing. Live and the export read the same stored values, so they
//! agree, and nothing moves while the song plays.

use super::super::comp::dynamics::Svf;
use super::crossover::SPLITS;
use crate::auto::AutoBus;
use crate::math::{gain_fast, log10, pow, sqrt};

pub const PROBES: usize = 12;
const LOW: f64 = 40.0;
const HIGH: f64 = 12000.0;
/// Samples gathered into one value of a probe.
const GATHER: i64 = 16;
/// Stored steps skipped while reading a song: the values are smoothed over
/// 1.5 s, so every fourth one says the same, and reading stays short.
const STRIDE: usize = 4;
/// Lifts quiet ranges over the gate of the loudness measure.
const LIFT: f64 = 30.0;

fn centre(p: usize) -> f64 {
    LOW * pow(HIGH / LOW, p as f64 / (PROBES - 1) as f64)
}

pub struct Probes {
    filters: [[Svf; 2]; PROBES],
    energy: [f64; PROBES],
    gathered: u32,
}

impl Probes {
    pub fn new() -> Probes {
        let mut filters = [[Svf::default(); 2]; PROBES];
        // As wide as the space between two neighbours.
        let ratio = pow(HIGH / LOW, 1.0 / (PROBES - 1) as f64);
        let q = sqrt(ratio) / (ratio - 1.0);
        for (p, pair) in filters.iter_mut().enumerate() {
            pair[0].tune(centre(p), q);
            pair[1].tune(centre(p), q);
        }
        Probes { filters, energy: [0.0; PROBES], gathered: 0 }
    }

    pub fn clear(&mut self) {
        self.filters.iter_mut().flatten().for_each(Svf::clear);
        self.energy = [0.0; PROBES];
        self.gathered = 0;
    }

    /// Takes one mono sample at song position `frame + i` and writes into the
    /// lanes from `first` on. Does nothing while stored values are replayed.
    pub fn push(&mut self, x: f64, auto: &mut AutoBus, first: usize, i: usize, frame: i64) {
        let pos = frame + i as i64;
        if pos % GATHER == 0 && self.gathered > 0 {
            let sign = if (pos / GATHER) % 2 == 0 { LIFT } else { -LIFT };
            for p in 0..PROBES {
                let v = (sign * (self.energy[p] / self.gathered as f64).sqrt()) as f32;
                auto.record(first + p, i, (v, v), (v, v));
                self.energy[p] = 0.0;
            }
            self.gathered = 0;
        }
        for (pair, energy) in self.filters.iter_mut().zip(&mut self.energy) {
            let k = 1.0 / pair[0].q();
            let once = pair[0].tick(x).1 * k;
            let twice = pair[1].tick(once).1 * k;
            *energy += twice * twice;
        }
        self.gathered += 1;
    }
}

/// The level of each range over the whole song, from the stored lanes. `None`
/// when nothing was heard.
fn levels(auto: &AutoBus, first: usize) -> Option<[f64; PROBES]> {
    let mut out = [-200.0; PROBES];
    let mut heard = false;
    for (p, level) in out.iter_mut().enumerate() {
        let values = &auto.lanes.get(first + p)?.input;
        let (mut sum, mut count, mut read) = (0.0, 0u32, 0u32);
        for &v in values.iter().step_by(STRIDE) {
            read += 1;
            if v > -69.9 {
                let g = gain_fast(v as f64);
                sum += g * g;
                count += 1;
            }
        }
        if count > 0 {
            *level = 10.0 * log10(sum / read as f64);
            heard = true;
        } else {
            *level = -100.0;
        }
    }
    heard.then_some(out)
}

/// Where `count` splits go for this song.
pub fn place(auto: &AutoBus, first: usize, count: usize) -> Option<[f64; SPLITS]> {
    let level = levels(auto, first)?;
    let step = log10(HIGH / LOW) / (PROBES - 1) as f64;
    let at = |hz: f64| {
        let x = (log10(hz / LOW) / step).clamp(0.0, (PROBES - 1) as f64);
        let p = (x as usize).min(PROBES - 2);
        level[p] + (level[p + 1] - level[p]) * (x - p as f64)
    };
    let mut out = [HIGH; SPLITS];
    let count = count.min(SPLITS);
    // Octaves between two evenly spaced splits; each may move half of that.
    let apart = log10(HIGH / LOW) / log10(2.0) / (count + 1) as f64;
    let reach = (0.5 * apart).min(1.25);
    for (j, split) in out.iter_mut().take(count).enumerate() {
        let start = LOW * pow(HIGH / LOW, (j + 1) as f64 / (count + 1) as f64);
        let mut best = (at(start), start);
        for k in 1..=(reach * 24.0) as i32 {
            for side in [-1.0, 1.0] {
                let hz = start * pow(2.0, side * k as f64 / 24.0);
                let v = at(hz);
                if v < best.0 - 0.01 {
                    best = (v, hz);
                }
            }
        }
        *split = crate::math::round(best.1);
    }
    Some(out)
}
