//! The scopes "attack" and "sustain" of any tool: the tool is given only the
//! start of each sound, or only the rest, and what it changes is put back onto
//! the whole. The two parts add up to the input, and a tool that changes nothing
//! passes every sample. The parts are told apart by the envelope difference of
//! `paw:transient`.

use crate::tool::CHUNK;
use crate::tools::transient::Attack;

pub struct AttackScope {
    detector: Attack,
    /// What the tool was given, held back by its latency.
    given: [Vec<f32>; 2],
    at: usize,
    /// Silent samples in a row, up to the latency.
    quiet: usize,
    /// What the tool was given at the time of the piece now coming out of it.
    due: [[f32; CHUNK]; 2],
}

impl AttackScope {
    pub fn new(latency: usize) -> AttackScope {
        AttackScope { detector: Attack::new(), given: [vec![0.0; latency], vec![0.0; latency]], at: 0, quiet: latency, due: [[0.0; CHUNK]; 2] }
    }

    pub fn reset(&mut self) {
        self.detector.reset();
        for c in &mut self.given {
            c.fill(0.0);
        }
        self.at = 0;
        self.quiet = self.given[0].len();
        self.due = [[0.0; CHUNK]; 2];
    }

    /// Cuts the first `n` samples of `piece`, at song position `pos`, down to the
    /// part the tool is to hear.
    pub fn split(&mut self, piece: &mut [[f32; CHUNK]; 2], n: usize, pos: i64, sustain: bool) {
        let latency = self.given[0].len();
        let silent = piece[0][..n].iter().chain(&piece[1][..n]).all(|&v| v == 0.0);
        if silent && self.quiet >= latency && self.detector.still() {
            for c in &mut self.due {
                c[..n].fill(0.0);
            }
            return;
        }
        self.quiet = if silent { (self.quiet + n).min(latency) } else { 0 };
        for i in 0..n {
            let level = piece[0][i].abs().max(piece[1][i].abs()) as f64;
            let attack = self.detector.weight(level, pos + i as i64);
            let w = if sustain { 1.0 - attack } else { attack };
            for c in 0..2 {
                let part = (piece[c][i] as f64 * w) as f32;
                piece[c][i] = part;
                self.due[c][i] = if latency == 0 { part } else { core::mem::replace(&mut self.given[c][self.at], part) };
            }
            if latency > 0 {
                self.at = (self.at + 1) % latency;
            }
        }
    }

    /// What the tool was not given of `dry`, at the piece now coming out of it.
    pub fn rest(&self, dry: &[[f32; CHUNK]; 2], n: usize) -> [[f32; CHUNK]; 2] {
        let mut rest = [[0.0; CHUNK]; 2];
        for c in 0..2 {
            for i in 0..n {
                rest[c][i] = dry[c][i] - self.due[c][i];
            }
        }
        rest
    }

    /// Puts what the tool did to its part back onto the whole, `dry`. In the
    /// numbers the part was given in, so no change is exactly no change.
    pub fn join(&self, dry: &[[f32; CHUNK]; 2], wet: &mut [[f32; CHUNK]; 2], n: usize) {
        for c in 0..2 {
            for i in 0..n {
                wet[c][i] = dry[c][i] + (wet[c][i] - self.due[c][i]);
            }
        }
    }
}
