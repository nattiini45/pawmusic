//! The master's older side-chain: a peak follower on the key track after its
//! fader, scaled by its loudest point in the whole song, lowers a target. The
//! loudest point is measured like an automatic value, so Live, the export and a
//! jump agree.

use crate::auto::TAKE_OVER;
use crate::graph::{Buf, BLOCK};
use crate::math::{exp, flush};
use crate::tool::RATE;

pub struct Duck {
    pub amount: f64,
    attack: f64,
    release: f64,
    env: f64,
    /// (loudest follower value, loudest key sample) heard so far.
    heard: (f64, f64),
    /// The same over the whole song, once measured.
    pub stored: Option<(f64, f64)>,
    /// Stored values arrived while playing: samples left of the move to them,
    /// and the loudest follower value in use before.
    over: (i64, f64),
}

impl Duck {
    pub fn new(amount: f64, attack_ms: f64, release_ms: f64) -> Duck {
        let coef = |ms: f64| exp(-1.0 / (ms * 0.001 * RATE).max(1.0));
        Duck { amount, attack: coef(attack_ms), release: coef(release_ms), env: 0.0, heard: (0.0, 0.0), stored: None, over: (0, 0.0) }
    }

    pub fn same_follower(&self, other: &Duck) -> bool {
        self.attack == other.attack && self.release == other.release
    }

    /// Takes over what an earlier build heard.
    pub fn adopt(&mut self, old: &Duck) {
        self.env = old.env;
        self.heard = old.heard;
        self.stored = old.stored;
    }

    /// Stored values that arrive while the song plays.
    pub fn take_over(&mut self, stored: (f64, f64)) {
        let (loudest, peak) = self.stored.unwrap_or(self.heard);
        self.stored = Some(stored);
        if peak >= 1e-8 {
            self.over = (TAKE_OVER, loudest);
        }
    }

    pub fn reset(&mut self) {
        self.env = 0.0;
        self.over = (0, 0.0);
        if self.stored.is_none() {
            self.heard = (0.0, 0.0);
        }
    }

    pub fn solve(&mut self) {
        self.stored = Some(self.heard);
    }

    /// Back to the running estimate, starting from the values in use.
    pub fn go_live(&mut self) {
        if let Some(stored) = self.stored.take() {
            self.heard = stored;
        }
    }

    pub fn run(&mut self, input: &Buf, key: &Buf, out: &mut Buf) {
        for i in 0..BLOCK {
            let x = key[i].abs().max(key[BLOCK + i].abs()) as f64;
            let a = if x > self.env { self.attack } else { self.release };
            self.env = flush(a * self.env + (1.0 - a) * x);
            if self.stored.is_none() {
                self.heard = (self.heard.0.max(self.env), self.heard.1.max(x));
            }
            let (mut loudest, peak) = self.stored.unwrap_or(self.heard);
            if self.over.0 > 0 {
                loudest += (self.over.1 - loudest) * self.over.0 as f64 / TAKE_OVER as f64;
                self.over.0 -= 1;
            }
            if peak >= 1e-8 {
                let follow = (self.env / loudest.max(1e-8)) as f32;
                let gain = 1.0f32 - (self.amount as f32) * follow;
                out[i] = input[i] * gain;
                out[BLOCK + i] = input[BLOCK + i] * gain;
            } else {
                out[i] = input[i];
                out[BLOCK + i] = input[BLOCK + i];
            }
        }
    }
}
