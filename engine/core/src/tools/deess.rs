//! `paw:deess`: turns down sharp sounds ("s", "sh", "t") in a voice, judged
//! against the voice around them, so a whispered line is treated like a shouted
//! one.
//!
//! The level in the sharp range is read against the level of the whole voice;
//! only the share counts. A vowel keeps most of its power below the range, a
//! sharp sound puts most of it inside (the energy-ratio measure long used for
//! sibilance, see U. Zoelzer, ed., "DAFX", 2nd ed., 2011, chapter on dynamics;
//! detector envelopes as in D. Giannoulis, M. Massberg and J. Reiss, JAES
//! 60(6), 2012). The gain looks 2 ms ahead. In split mode two shelves cut the
//! range and nothing else; at 0 dB they are exactly flat.

use crate::math::{db_fast, gain_fast, time_coef};
use crate::tool::{Auto, Control, Def, Group, Io, Params, Status, Tool, RATE};
use crate::tools::transient::dsp::{twice, warp, Coef, Pair, Svf};

/// The gain moves this long before the sound.
const LOOK: usize = 96;
/// The detector moves once in this many samples, on the grid of the song position.
const STEP: i64 = 4;
/// How far outside the range the shelves turn.
const CORNER: f64 = 1.2;
/// dB of cut per dB over the threshold.
const SLOPE: f64 = 1.5;
/// Sound this far under the voice's recent loudest is left alone.
const GATE_DB: f64 = 35.0;
/// The recent loudest falls no further than this, so silence comes to rest.
const REST_DB: f64 = -100.0;

const AMOUNT: usize = 0;
const THRESHOLD: usize = 1;
const RANGE: usize = 2;
const LO: usize = 3;
const HI: usize = 4;
const ATTACK: usize = 5;
const RELEASE: usize = 6;
const MODE: usize = 7;
const LISTEN: usize = 8;

const CONTROLS: &[Control] = &[
    Control::linear("amount", "Amount", "%", 0.0, 100.0, 50.0, 1.0, "One control for how strongly sharp sounds are turned down. 0 leaves everything as it is."),
    Control::linear("threshold_db", "Threshold", "dB", -30.0, 0.0, -10.0, 0.1, "A sound counts as sharp when its sharp range comes this close to the whole voice."),
    Control::linear("range_db", "Most cut", "dB", 0.0, 24.0, 8.0, 0.1, "No sharp sound is turned down by more than this."),
    Control::log("lo_hz", "From", "Hz", 2000.0, 12000.0, 4500.0, 1.0, "Lowest frequency that counts as sharp."),
    Control::log("hi_hz", "To", "Hz", 4000.0, 20000.0, 12000.0, 1.0, "Highest frequency that counts as sharp. At 16000 or above the cut has no upper end."),
    Control::log("attack_ms", "Attack", "ms", 0.1, 20.0, 0.5, 0.1, "How fast the cut comes."),
    Control::log("release_ms", "Release", "ms", 5.0, 300.0, 30.0, 1.0, "How fast the cut goes away."),
    Control::choice("mode", "Mode", &["split", "whole"], 0, "Split turns down only the sharp range; whole turns down the whole voice during a sharp sound."),
    Control::choice("listen", "Listen", &["off", "removed", "detector"], 0, "Hear what is taken away, or what the detector hears. Turn auto level off to hear true levels.").fixed(),
];

const WORDS: &[Control] = &[
    Control::linear("from_s", "From", "s", 0.0, 36000.0, 0.0, 0.001, "Where the word starts, in seconds from the start of the song.").fixed(),
    Control::linear("to_s", "To", "s", 0.0, 36000.0, 0.0, 0.001, "Where it ends.").fixed(),
    Control::linear("cut", "Cut", "%", 0.0, 200.0, 100.0, 1.0, "Scales the cut in this word: 0 leaves it as it is, 200 cuts twice as far.").fixed(),
];

const GROUPS: &[Group] = &[Group { name: "words", label: "Words", max: 512, controls: WORDS, keyed: false }];

struct Deess {
    delay: [[f64; 2]; LOOK],
    at: usize,
    sharp_high: [Svf; 2],
    sharp_low: Svf,
    voice: Svf,
    shelves: [Svf; 2],
    shelf: [Coef; 2],
    /// The cut the shelves are set to.
    shelf_cut: f64,
    /// Silent samples in a row, up to the length of the delay.
    silent: usize,
    /// Summed power in the sharp range and of the whole voice since the last step.
    since: [f64; 2],
    power: [f64; 2],
    /// The voice's recent loudest, in dB.
    loud: f64,
    /// The cut in dB, and the linear gain of whole mode.
    cut: f64,
    gain: f64,
    gain_step: f64,
    ratio_db: f64,
    coef_hp: Coef,
    coef_lp: Coef,
    coef_voice: Coef,
    warped: [f64; 2],
    threshold: f64,
    range: f64,
    attack: f64,
    release: f64,
    env: f64,
    loud_fall: f64,
}

impl Deess {
    /// Nothing is left, and more silence would change nothing.
    fn quiet(&self) -> bool {
        self.silent >= LOOK
            && self.cut == 0.0
            && self.shelf_cut == 0.0
            && self.gain == 1.0
            && self.gain_step == 0.0
            && self.loud <= REST_DB
            && self.power == [0.0; 2]
            && self.since == [0.0; 2]
            && self.sharp_high.iter().chain(&self.shelves).all(Svf::quiet)
            && self.sharp_low.quiet()
            && self.voice.quiet()
    }

    fn settle(&mut self) {
        for f in self.sharp_high.iter_mut().chain(&mut self.shelves) {
            f.settle();
        }
        self.sharp_low.settle();
        self.voice.settle();
    }

    fn set_shelves(&mut self) {
        self.shelf_cut = self.cut;
        self.shelf[0] = Coef::high_shelf(self.warped[0], -self.cut);
        if self.warped[1] > 0.0 {
            self.shelf[1] = Coef::high_shelf(self.warped[1], self.cut);
        }
    }

    /// `scale` is the hand setting of the word the sound belongs to.
    fn step(&mut self, scale: f64) {
        let steps = STEP as f64;
        for k in 0..2 {
            let x = self.since[k] / steps;
            self.since[k] = 0.0;
            self.power[k] += self.env * (x - self.power[k]);
            if self.power[k] < 1e-16 {
                self.power[k] = 0.0;
            }
        }
        let [sharp, voice] = self.power;
        let level = 0.5 * db_fast(voice.max(1e-16));
        self.loud = level.max(self.loud - self.loud_fall).max(REST_DB);
        let want = if voice > 0.0 && level > self.loud - GATE_DB {
            self.ratio_db = 0.5 * db_fast(sharp.max(1e-20) / voice);
            ((self.ratio_db - self.threshold) * SLOPE).clamp(0.0, self.range) * scale
        } else {
            self.ratio_db = -60.0;
            0.0
        };
        let c = if want > self.cut { self.attack } else { self.release };
        self.cut += c * (want - self.cut);
        if want == 0.0 && self.cut < 1e-4 {
            self.cut = 0.0;
        }
    }
}

impl Tool for Deess {
    fn latency(&self) -> usize {
        LOOK
    }

    fn settled(&self) -> bool {
        self.quiet()
    }

    fn reset(&mut self) {
        self.delay = [[0.0; 2]; LOOK];
        self.at = 0;
        self.sharp_high = Default::default();
        self.sharp_low = Svf::default();
        self.voice = Svf::default();
        self.shelves = Default::default();
        self.since = [0.0; 2];
        self.power = [0.0; 2];
        self.loud = REST_DB;
        self.cut = 0.0;
        self.gain = 1.0;
        self.gain_step = 0.0;
        self.ratio_db = -60.0;
        self.silent = LOOK;
        self.set_shelves();
    }

    fn update(&mut self, p: &Params) {
        let amount = p.get(AMOUNT);
        self.range = p.get(RANGE) * (amount / 50.0).min(1.5);
        self.threshold = p.get(THRESHOLD) - (amount - 50.0) * 0.12;
        let lo = p.get(LO);
        let hi = p.get(HI).max(lo * 1.2);
        // The shelves turn a little outside the range, so the whole range gets the cut.
        self.warped = [warp(lo / CORNER), if hi >= 16000.0 { 0.0 } else { warp(hi * CORNER) }];
        self.coef_hp = Coef::high(warp(lo));
        self.coef_lp = Coef::low(warp(hi));
        self.coef_voice = Coef::high(warp(90.0));
        let rate = RATE / STEP as f64;
        self.env = time_coef(2.0, rate);
        self.attack = time_coef(p.get(ATTACK), rate);
        self.release = time_coef(p.get(RELEASE), rate);
        self.loud_fall = 20.0 / rate;
        // The frequencies may have moved: the shelves are set again.
        self.shelf_cut = f64::NAN;
    }

    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let silent = io.left.iter().chain(io.right.iter()).all(|&v| v == 0.0);
        if silent && self.quiet() {
            self.at = (self.at + n) % LOOK;
            io.meters.fill(0.0);
            return;
        }
        let split = io.params.get(MODE) < 0.5;
        let listen = io.params.get(LISTEN) as usize;
        for i in 0..n {
            let pos = io.frame + i as i64;
            self.silent = if io.left[i] == 0.0 && io.right[i] == 0.0 { (self.silent + 1).min(LOOK) } else { 0 };
            let x = Pair::new(io.left[i] as f64, io.right[i] as f64);
            let sharp = self.sharp_low.tick(&self.coef_lp, twice(&mut self.sharp_high, &self.coef_hp, x));
            let [a, b] = sharp.get();
            let [c, d] = self.voice.tick(&self.coef_voice, x).get();
            self.since[0] += (a * a).max(b * b);
            self.since[1] += (c * c).max(d * d);
            if pos.rem_euclid(STEP) == STEP - 1 {
                // The cut set now reaches the sound that came in `LOOK` ago.
                let at = (pos - LOOK as i64) as f64 / RATE;
                let p = io.params;
                let scale = (0..p.count(0)).find(|&w| at >= p.item(0, w, 0) && at < p.item(0, w, 1)).map_or(1.0, |w| p.item(0, w, 2) / 100.0);
                self.step(scale);
                let next = if split { 1.0 } else { gain_fast(-self.cut) };
                if (next - self.gain).abs() < 1e-12 {
                    (self.gain, self.gain_step) = (next, 0.0);
                } else {
                    self.gain_step = (next - self.gain) / STEP as f64;
                }
            }
            if pos.rem_euclid(8) == 0 && self.cut != self.shelf_cut {
                self.set_shelves();
            }
            self.gain += self.gain_step;

            let [dl, dr] = self.delay[self.at];
            let [sl, sr] = if listen == 2 { sharp.get() } else { x.get() };
            self.delay[self.at] = [sl, sr];
            self.at = (self.at + 1) % LOOK;
            // On the song's grid, so host blocks do not change when tiny values
            // are dropped.
            if pos.rem_euclid(16) == 15 {
                self.settle();
            }
            if listen == 2 {
                io.left[i] = dl as f32;
                io.right[i] = dr as f32;
                continue;
            }
            let dry = Pair::new(dl, dr);
            let y = if split {
                let mut y = self.shelves[0].tick(&self.shelf[0], dry);
                if self.warped[1] > 0.0 {
                    y = self.shelves[1].tick(&self.shelf[1], y);
                }
                y
            } else {
                dry.mul(Pair::splat(self.gain))
            };
            let [l, r] = if listen == 1 { dry.sub(y).get() } else { y.get() };
            io.left[i] = l as f32;
            io.right[i] = r as f32;
        }
        if self.quiet() {
            io.meters.fill(0.0);
        } else {
            io.meters[0] = self.cut as f32;
            io.meters[1] = self.ratio_db as f32;
        }
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let flat = Coef::high_shelf(warp(8000.0), 0.0);
    let pass = Coef::low(warp(8000.0));
    let mut t = Deess {
        delay: [[0.0; 2]; LOOK],
        at: 0,
        sharp_high: Default::default(),
        sharp_low: Svf::default(),
        voice: Svf::default(),
        shelves: Default::default(),
        shelf: [flat; 2],
        shelf_cut: 0.0,
        silent: LOOK,
        since: [0.0; 2],
        power: [0.0; 2],
        loud: REST_DB,
        cut: 0.0,
        gain: 1.0,
        gain_step: 0.0,
        ratio_db: -60.0,
        coef_hp: pass,
        coef_lp: pass,
        coef_voice: pass,
        warped: [0.0; 2],
        threshold: 0.0,
        range: 0.0,
        attack: 1.0,
        release: 1.0,
        env: 1.0,
        loud_fall: 0.0,
    };
    t.update(params);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:deess",
    version: 1,
    label: "De-esser",
    status: Status::Ready,
    controls: CONTROLS,
    groups: GROUPS,
    key: false,
    meters: &["reduction_db", "sharpness_db"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make,
}];
