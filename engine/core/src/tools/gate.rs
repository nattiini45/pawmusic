//! `paw:gate`: a gate and downward expander with an opening and a closing
//! threshold, and a duck mode that lowers the sound while the key is heard.
//! Detector, filters and time constants are those of `dynamics.rs`.

use super::comp::dynamics::{KeyFilter, Line, PeakEnv, RmsEnv, SlideMax, LOOK_LONG, LOOK_SHORT};

use crate::math::{db_fast, flush, gain_fast, round, time_coef};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE};

const OPEN: usize = 0;
const CLOSE: usize = 1;
const RANGE: usize = 2;
const SLOPE: usize = 3;
const ATTACK: usize = 4;
const HOLD: usize = 5;
const RELEASE: usize = 6;
const MODE: usize = 7;
const DETECT: usize = 8;
const LOOK: usize = 9;
const LONG: usize = 10;
const KEY_HP: usize = 11;
const KEY_LP: usize = 12;
const LINK: usize = 13;
const LISTEN: usize = 14;

const CONTROLS: &[Control] = &[
    Control::linear("open_db", "Open", "dB", -80.0, 0.0, -40.0, 0.1, "Level at which the gate opens."),
    Control::linear("close_db", "Close", "dB", -80.0, 0.0, -46.0, 0.1, "Level below which it closes again; never above Open."),
    Control::linear("range_db", "Range", "dB", 0.0, 90.0, 60.0, 0.1, "Most the sound is lowered."),
    Control::log("ratio", "Ratio", ":1", 1.0, 100.0, 100.0, 0.01, "dB down per dB under the threshold. 2 expands gently, 100 gates."),
    Control::log("attack_ms", "Attack", "ms", 0.05, 500.0, 1.0, 0.01, "Time to cover 63 % of the way when opening, or when ducking down."),
    Control::linear("hold_ms", "Hold", "ms", 0.0, 2000.0, 40.0, 1.0, "Stays open this long after the level falls below Close."),
    Control::log("release_ms", "Release", "ms", 5.0, 3000.0, 150.0, 0.1, "Time to cover 63 % of the way when closing, or returning."),
    Control::choice("mode", "Mode", &["gate", "duck"], 0, "Gate lowers when the key is quiet; duck lowers when it is heard, by Range."),
    Control::choice("detect", "Detect", &["peak", "rms"], 0, "Listen to peaks, or to the average over 10 ms."),
    Control::linear("lookahead_ms", "Lookahead", "ms", 0.0, 20.0, 0.0, 0.1, "The gate moves this long before the sound. Above 2 ms needs Long lookahead."),
    Control::switch("long_lookahead", "Long lookahead", false, "Reserves 20 ms instead of 2 ms; the song is delayed to match.").structural(),
    Control::log("key_hp_hz", "Key low cut", "Hz", 10.0, 2000.0, 10.0, 1.0, "The detector ignores what is below. 10 is off."),
    Control::log("key_lp_hz", "Key high cut", "Hz", 200.0, 22000.0, 22000.0, 1.0, "The detector ignores what is above. 22000 is off."),
    Control::linear("stereo_link", "Stereo link", "%", 0.0, 100.0, 100.0, 1.0, "100 % opens and closes both sides together."),
    Control::choice("listen", "Listen", &["off", "key", "removed"], 0, "Hear what the detector hears, or what is taken away.").fixed(),
];

struct Side {
    peak: PeakEnv,
    rms: RmsEnv,
    open: bool,
    quiet: u32,
    /// dB taken away now.
    y: f64,
    ahead: SlideMax,
    gain: Line,
    sound: Line,
}

struct Gate {
    sides: [Side; 2],
    filter: KeyFilter,
    reserve: usize,
    open: f64,
    close: f64,
    range: f64,
    slope: f64,
    attack: f64,
    release: f64,
    hold: u32,
    duck: bool,
    average: bool,
    look: usize,
    link: f64,
    tuned: (f64, f64),
    /// No sound heard since the last reset.
    fresh: bool,
}

impl Tool for Gate {
    fn latency(&self) -> usize {
        self.reserve
    }

    fn reset(&mut self) {
        self.filter.clear();
        self.fresh = true;
        for s in &mut self.sides {
            s.peak = PeakEnv::default();
            s.rms.clear();
            s.open = false;
            s.quiet = 0;
            s.ahead.clear();
            s.gain.clear();
            s.sound.clear();
        }
    }

    fn update(&mut self, p: &Params) {
        self.open = p.get(OPEN);
        self.close = p.get(CLOSE).min(self.open);
        self.range = p.get(RANGE);
        self.slope = p.get(SLOPE) - 1.0;
        self.attack = time_coef(p.get(ATTACK), RATE);
        self.release = time_coef(p.get(RELEASE), RATE);
        self.hold = round(p.get(HOLD) * 1e-3 * RATE) as u32;
        self.duck = p.get(MODE) >= 0.5;
        self.average = p.get(DETECT) >= 0.5;
        self.look = (round(p.get(LOOK) * 1e-3 * RATE) as usize).min(self.reserve);
        self.link = p.get(LINK) * 0.01;
        let filter = (p.get(KEY_HP), p.get(KEY_LP));
        if filter != self.tuned {
            self.filter.tune(filter.0, filter.1);
            self.tuned = filter;
        }
    }

    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let mut key = [[0.0f32; CHUNK]; 2];
        let keyed = match io.key() {
            Some((l, r)) => {
                key[0][..n].copy_from_slice(l);
                key[1][..n].copy_from_slice(r);
                true
            }
            None => false,
        };
        let listen = io.params.get(LISTEN) as usize;
        if self.fresh {
            // A gate starts closed; a ducker starts out of the way.
            let at_rest = if self.duck { 0.0 } else { self.range };
            for s in &mut self.sides {
                s.y = at_rest;
                for _ in 0..self.reserve {
                    s.gain.tick(at_rest, 0);
                }
            }
            self.fresh = false;
        }
        for i in 0..n {
            let x = [io.left[i] as f64, io.right[i] as f64];
            let det = if keyed { [key[0][i] as f64, key[1][i] as f64] } else { x };
            let mut heard = [0.0; 2];
            let mut level = [0.0; 2];
            for c in 0..2 {
                let s = &mut self.sides[c];
                heard[c] = self.filter.tick(c, det[c]);
                let env = if self.average { s.rms.tick(heard[c]) } else { s.peak.tick(heard[c]) };
                level[c] = db_fast(env.max(1e-9));
            }
            let loudest = level[0].max(level[1]);
            let mut gr = [0.0; 2];
            for c in 0..2 {
                let s = &mut self.sides[c];
                let level = level[c] + self.link * (loudest - level[c]);
                if level >= self.open {
                    s.open = true;
                    s.quiet = 0;
                } else if level < self.close && s.open {
                    if s.quiet >= self.hold {
                        s.open = false;
                    } else {
                        s.quiet += 1;
                    }
                } else {
                    s.quiet = 0;
                }
                let target = match (self.duck, s.open) {
                    (false, true) | (true, false) => 0.0,
                    (false, false) => ((self.open - level) * self.slope).clamp(0.0, self.range),
                    (true, true) => self.range,
                };
                // Looking ahead opens a gate early and starts a duck early.
                let target = match (self.look, self.duck) {
                    (0, _) => target,
                    (l, true) => s.ahead.tick(target, l + 1),
                    (l, false) => -s.ahead.tick(-target, l + 1),
                };
                let attacking = if self.duck { target > s.y } else { target < s.y };
                let coef = if attacking { self.attack } else { self.release };
                s.y = flush(s.y + coef * (target - s.y));
                gr[c] = s.gain.tick(s.y, self.reserve - self.look);
            }
            let mut out = [0.0; 2];
            for c in 0..2 {
                let dry = self.sides[c].sound.tick(if listen == 1 { heard[c] } else { x[c] }, self.reserve);
                out[c] = match listen {
                    1 => dry,
                    2 => dry * (1.0 - gain_fast(-gr[c])),
                    _ => dry * gain_fast(-gr[c]),
                };
            }
            io.left[i] = out[0] as f32;
            io.right[i] = out[1] as f32;
            io.meters[0] = gr[0].min(gr[1]) as f32;
        }
        io.meters[1] = f32::from(u8::from(self.sides[0].open || self.sides[1].open));
    }
}

fn make(p: &Params) -> Box<dyn Tool> {
    let reserve = if p.get(LONG) >= 0.5 { LOOK_LONG } else { LOOK_SHORT };
    let side = || Side { peak: PeakEnv::default(), rms: RmsEnv::new(), open: false, quiet: 0, y: 0.0, ahead: SlideMax::new(), gain: Line::new(reserve), sound: Line::new(reserve) };
    let mut t = Gate {
        sides: [side(), side()],
        filter: KeyFilter::default(),
        reserve,
        open: 0.0,
        close: 0.0,
        range: 0.0,
        slope: 0.0,
        attack: 1.0,
        release: 1.0,
        hold: 0,
        duck: false,
        average: false,
        look: 0,
        link: 1.0,
        tuned: (-1.0, -1.0),
        fresh: true,
    };
    t.update(p);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:gate",
    version: 1,
    label: "Gate",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: &["reduction_db", "open"],
    auto: Auto::NONE,
    make,
}];
