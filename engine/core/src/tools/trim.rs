//! `paw:trim`: gain with optional ducking from a key. It is the worked example of
//! the tool contract and the tool the core's routing tests use. Studio and agents
//! do not list it.

use crate::math::{db_fast, flush, gain_fast, time_coef};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, RATE};

/// Fixed lookahead, so a duck starts just before the key hits.
pub const LOOKAHEAD: usize = 96;

const GAIN: usize = 0;
const DUCK: usize = 1;
const THRESHOLD: usize = 2;
const ATTACK: usize = 3;
const RELEASE: usize = 4;

const CONTROLS: &[Control] = &[
    Control::linear("gain_db", "Gain", "dB", -48.0, 24.0, 0.0, 0.1, "Turns the track up or down."),
    Control::linear("duck_db", "Duck", "dB", 0.0, 48.0, 0.0, 0.1, "Most the key can lower this track."),
    Control::linear("threshold_db", "Threshold", "dB", -80.0, 0.0, -30.0, 0.1, "Key level above which the track is lowered, dB for dB."),
    Control::log("attack_ms", "Attack", "ms", 0.1, 200.0, 2.0, 0.1, "How fast it lowers."),
    Control::log("release_ms", "Release", "ms", 1.0, 2000.0, 80.0, 1.0, "How fast it returns."),
];

struct Trim {
    delay: [[f32; LOOKAHEAD]; 2],
    at: usize,
    env: f64,
    attack: f64,
    release: f64,
}

impl Tool for Trim {
    fn latency(&self) -> usize {
        LOOKAHEAD
    }
    fn reset(&mut self) {
        self.delay = [[0.0; LOOKAHEAD]; 2];
        self.at = 0;
        self.env = 0.0;
    }
    fn settled(&self) -> bool {
        self.env == 0.0 && self.delay.iter().flatten().all(|&v| v == 0.0)
    }
    fn update(&mut self, p: &Params) {
        self.attack = time_coef(p.get(ATTACK), RATE);
        self.release = time_coef(p.get(RELEASE), RATE);
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let threshold = io.params.get(THRESHOLD);
        let duck = io.params.get(DUCK);
        let mut key = [[0.0f32; crate::tool::CHUNK]; 2];
        let keyed = match io.key() {
            Some((l, r)) => {
                key[0][..n].copy_from_slice(l);
                key[1][..n].copy_from_slice(r);
                true
            }
            None => false,
        };
        for i in 0..n {
            let target = if keyed {
                let peak = key[0][i].abs().max(key[1][i].abs()) as f64;
                (db_fast(peak.max(1e-12)) - threshold).clamp(0.0, duck)
            } else {
                0.0
            };
            let c = if target > self.env { self.attack } else { self.release };
            self.env = flush(self.env + c * (target - self.env));
            let gain = gain_fast(io.ramp(GAIN, i) - self.env) as f32;
            let at = self.at;
            let (l, r) = (self.delay[0][at], self.delay[1][at]);
            self.delay[0][at] = io.left[i];
            self.delay[1][at] = io.right[i];
            self.at = (at + 1) % LOOKAHEAD;
            io.left[i] = l * gain;
            io.right[i] = r * gain;
        }
        io.meters[0] = self.env as f32;
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let mut t = Trim { delay: [[0.0; LOOKAHEAD]; 2], at: 0, env: 0.0, attack: 1.0, release: 1.0 };
    t.update(params);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:trim",
    version: 1,
    label: "Trim",
    status: Status::Reference,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: &["reduction_db"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make,
}];
