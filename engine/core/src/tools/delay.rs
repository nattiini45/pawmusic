//! `paw:delay`: a delay locked to the song. Note values or milliseconds, two
//! sides, ping-pong, reverse, filters and saturation inside the feedback,
//! pitch drift, width, freeze, ducking and Clear (`space.rs`).
//!
//! Repeats land on the exact sample, fractions of a sample included. A change of
//! time cross-fades, and everything that moves by itself is computed from the
//! song position.

use crate::math::{exp2_fast, flush, gain_fast, sin, time_coef, PI};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE};

use super::drive::over::{self, Curve, Downsampler, Lane, Shaper, Upsampler, F2};
use super::reverb::space::{sinc_table, with_duck_controls, Duck, Head, Line, OnePole, NOTE_NAMES, NOTE_QUARTERS, QUARTER_NOTE};

const SYNC: usize = 0;
const NOTE: usize = 1;
const TIME: usize = 2;
const LINK: usize = 3;
const NOTE_R: usize = 4;
const TIME_R: usize = 5;
const MODE: usize = 6;
const FEEDBACK: usize = 7;
const LOWCUT: usize = 8;
const HIGHCUT: usize = 9;
const LOOP_DRIVE: usize = 10;
const DRIFT: usize = 11;
const DRIFT_HZ: usize = 12;
const WIDTH: usize = 13;
const FREEZE: usize = 14;
const AMOUNT: usize = 15;
const DRY: usize = 16;
const DUCK: usize = 17;

const STEREO: usize = 0;
const PING_PONG: usize = 1;
const REVERSE: usize = 2;

/// Longest time of one repeat: 5 s.
const LONGEST: f64 = 240_000.0;
const OS: usize = 8;

const CONTROLS: &[Control] = with_duck_controls![
    Control::switch("sync", "Follow tempo", true, "Times are note values of the song; off, they are milliseconds."),
    Control::choice("note", "Note", NOTE_NAMES, QUARTER_NOTE, "Time between repeats; d is dotted, t is triplet."),
    Control::log("time_ms", "Time", "ms", 1.0, 5000.0, 375.0, 0.1, "Time between repeats with Follow tempo off."),
    Control::switch("link", "Link sides", true, "The right side uses the left side's time."),
    Control::choice("note_r", "Right note", NOTE_NAMES, QUARTER_NOTE, "Right side's note value when the sides are not linked."),
    Control::log("time_r_ms", "Right time", "ms", 1.0, 5000.0, 375.0, 0.1, "Right side's time when the sides are not linked."),
    Control::choice("mode", "Mode", &["stereo", "ping_pong", "reverse"], STEREO, "Stereo keeps the sides apart, ping-pong bounces between them, reverse plays each stretch backwards."),
    Control::linear("feedback", "Feedback", "", 0.0, 1.0, 0.35, 0.01, "How much of each repeat feeds the next; 1 never fades."),
    Control::log("lowcut_hz", "Low cut", "Hz", 20.0, 2000.0, 100.0, 1.0, "Removes lows from the repeats, more on every pass; 20 is off."),
    Control::log("highcut_hz", "High cut", "Hz", 500.0, 20000.0, 8000.0, 1.0, "Removes highs from the repeats, more on every pass; 20000 is off."),
    Control::linear("loop_drive_db", "Loop drive", "dB", 0.0, 24.0, 0.0, 0.1, "Saturates the repeats; loud ones soften first."),
    Control::linear("drift_cents", "Drift", "cents", 0.0, 50.0, 0.0, 0.1, "Slow pitch movement of the repeats, like an uneven tape."),
    Control::log("drift_hz", "Drift rate", "Hz", 0.05, 8.0, 0.6, 0.01, "How fast the drift moves.").fixed(),
    Control::linear("width", "Width", "", 0.0, 2.0, 1.0, 0.01, "Stereo width of the repeats; 0 is mono."),
    Control::switch("freeze", "Freeze", false, "Holds what is in the delay and repeats it without end."),
    Control::linear("amount_db", "Amount", "dB", -60.0, 12.0, -12.0, 0.1, "Level of the repeats; -60 is silent."),
    Control::switch("dry", "Keep dry", true, "Passes the untouched sound too; turn off on a return."),
];

/// Saturation that leaves quiet repeats at their level.
struct Soft;

impl Curve for Soft {
    #[inline(always)]
    fn value(&self, x: f64) -> f64 {
        x / (1.0 + x * x).sqrt()
    }
    #[inline(always)]
    fn integral(&self, x: f64) -> f64 {
        (1.0 + x * x).sqrt() - 1.0
    }
    #[inline(always)]
    fn run(&self, last: F2, xs: &mut [F2]) -> F2 {
        over::run_root(1.0, last, xs)
    }
}

struct Loop {
    line: Line,
    head: Head,
    low: OnePole,
    high: OnePole,
}

impl Loop {
    fn new() -> Loop {
        Loop { line: Line::new(2 * LONGEST as usize), head: Head::default(), low: OnePole::default(), high: OnePole::default() }
    }
    fn reset(&mut self) {
        self.line.reset();
        self.head.reset();
        self.low.reset();
        self.high.reset();
    }
}

/// The saturator in the loop, both sides side by side.
struct Saturator {
    up: Upsampler<F2>,
    shape: Shaper,
    down: Downsampler<F2>,
    /// Samples it has heard, up to when it is fully in.
    warm: usize,
}

/// Longer than the oversampler's delay.
const WARM: usize = 128;

impl Saturator {
    fn new() -> Saturator {
        Saturator { up: Upsampler::new(OS), shape: Shaper::default(), down: Downsampler::new(OS), warm: 0 }
    }
    fn reset(&mut self) {
        self.up.reset();
        self.shape = Shaper::default();
        self.down.reset();
        self.warm = 0;
    }
    #[inline]
    fn run(&mut self, x: F2, gain: f64) -> F2 {
        let mut up = [F2::splat(0.0); over::MAX];
        self.up.tick(x, &mut up);
        for v in up.iter_mut().take(OS) {
            *v = v.times(gain);
        }
        self.shape.run(&Soft, &mut up[..OS]);
        for v in up.iter_mut().take(OS) {
            *v = *v / F2::splat(gain);
        }
        self.down.tick(&mut up)
    }
}

/// Below this a sample in the loop is as good as none.
const NOTHING: f64 = 1e-10;

struct Delay {
    sides: [Loop; 2],
    saturator: Saturator,
    /// Samples in a row with nothing coming in and nothing going round.
    quiet: usize,
    /// The last piece was left out and the meters are at rest.
    resting: bool,
    table: Vec<f32>,
    duck: Duck,
    low: f64,
    high: f64,
    freeze: f64,
    /// Reverse stretch in samples, and the gain used while it changes.
    stretch: [usize; 2],
    fade: [f64; 2],
    times: [f64; 2],
}

impl Delay {
    fn time(p: &Params, side: usize, quarter: f64) -> f64 {
        let linked = side == 0 || p.get(LINK) >= 0.5;
        let samples = if p.get(SYNC) >= 0.5 {
            quarter * NOTE_QUARTERS[p.get(if linked { NOTE } else { NOTE_R }) as usize]
        } else {
            p.get(if linked { TIME } else { TIME_R }) * RATE * 1e-3
        };
        samples.clamp(1.0, LONGEST)
    }
}

impl Tool for Delay {
    fn reset(&mut self) {
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover) {
            return;
        }
        for s in &mut self.sides {
            s.reset();
        }
        self.saturator.reset();
        self.quiet = 0;
        self.resting = false;
        self.duck.reset();
        self.freeze = -1.0;
        self.stretch = [0; 2];
        self.fade = [1.0; 2];
    }
    fn settled(&self) -> bool {
        // A tool that never falls quiet is never settled.
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Hiss) {
            return false;
        }
        self.resting
    }
    fn update(&mut self, p: &Params) {
        if self.resting {
            // Nothing is heard, so a new setting is taken up at once.
            self.freeze = -1.0;
            self.stretch = [0; 2];
            self.fade = [1.0; 2];
        }
        self.low = if p.get(LOWCUT) > 20.5 { OnePole::coef(p.get(LOWCUT)) } else { 0.0 };
        self.high = if p.get(HIGHCUT) < 19990.0 { OnePole::coef(p.get(HIGHCUT)) } else { 1.0 };
        self.duck.update(p);
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let p = io.params;
        // The whole line has been written over with silence: nothing to work out.
        let silent = |l: &[f32], r: &[f32]| l.iter().chain(r).all(|&v| v == 0.0);
        self.resting = self.quiet > self.sides[0].line.capacity()
            && silent(io.left, io.right)
            && io.key().is_none_or(|(l, r)| silent(l, r))
            && self.duck.at_rest();
        if self.resting {
            for s in &mut self.sides {
                s.head.reset();
            }
            io.meters[0] = 0.0;
            io.meters[1] = 0.0;
            #[cfg(test)]
            super::reverb::space::planted::spoil(io);
            return;
        }
        let quarter = io.quarter;
        let mode = p.get(MODE) as usize;
        let frozen = if p.get(FREEZE) >= 0.5 { 1.0 } else { 0.0 };
        if self.freeze < 0.0 {
            self.freeze = frozen;
        }
        let glide = time_coef(10.0, RATE);
        let rate = p.get(DRIFT_HZ);
        // The drift is read off the song position at the ends of this grid piece.
        let grid = io.frame.div_euclid(CHUNK as i64) * CHUNK as i64;
        let mut sway = [[0.0; 2]; 2];
        if p.get(DRIFT) > 0.0 || p.was(DRIFT) > 0.0 {
            for (c, ends) in sway.iter_mut().enumerate() {
                *ends = [grid, grid + CHUNK as i64].map(|at| sin(2.0 * PI * rate * at as f64 / RATE + c as f64 * PI * 0.5));
            }
        }
        for (c, side) in self.sides.iter_mut().enumerate() {
            let mut t = Delay::time(p, c, quarter);
            if frozen > 0.5 {
                // Whole samples loop without losing anything.
                t = crate::math::round(t);
            }
            // The newest sample in the line is already one sample old.
            side.head.aim(t - 1.0);
            self.times[c] = side.head.target() + 1.0;
        }

        let mut lead = [[0.0f64; CHUNK]; 2];
        match io.key() {
            Some((l, r)) => {
                for i in 0..n {
                    lead[0][i] = l[i] as f64;
                    lead[1][i] = r[i] as f64;
                }
            }
            None => {
                for i in 0..n {
                    lead[0][i] = io.left[i] as f64;
                    lead[1][i] = io.right[i] as f64;
                }
            }
        }

        let mut wet = [[0.0f64; CHUNK]; 2];
        for i in 0..n {
            self.freeze += glide * (frozen - self.freeze);
            if (self.freeze - frozen).abs() < 1e-6 {
                self.freeze = frozen;
            }
            let hold = self.freeze;
            let drive = io.ramp(LOOP_DRIVE, i);
            let amount = drive.min(1.0) * (1.0 - hold);
            let gain = gain_fast(drive);
            let cents = io.ramp(DRIFT, i);
            let swing = if cents > 0.0 { (exp2_fast(cents / 1200.0) - 1.0) * RATE / (2.0 * PI * rate) } else { 0.0 };
            let at = io.frame + i as i64;
            let along = (at - grid) as f64 / CHUNK as f64;

            let mut back = [0.0; 2];
            let mut heard = [0.0; 2];
            let mut raw = [0.0; 2];
            let mut early = [0.0; 2];
            // The oversampler is late by `lag`, so its input is read that much sooner.
            let lag = over::latency(OS) as f64;
            let driving = self.saturator.warm > 0 || amount > 0.0;
            for c in 0..2 {
                let offset = if swing > 0.0 { swing * (sway[c][0] + along * (sway[c][1] - sway[c][0])) } else { 0.0 };
                let side = &mut self.sides[c];
                if mode == REVERSE {
                    // Stretch k plays stretch k - 1 backwards.
                    let want = crate::math::round(self.times[c]).max(2.0) as usize;
                    if self.stretch[c] == 0 {
                        self.stretch[c] = want;
                    }
                    let step = 1.0 / 240.0;
                    if self.stretch[c] != want {
                        self.fade[c] -= step;
                        if self.fade[c] <= 0.0 {
                            self.fade[c] = 0.0;
                            self.stretch[c] = want;
                        }
                    } else {
                        self.fade[c] = (self.fade[c] + step).min(1.0);
                    }
                    let s = self.stretch[c];
                    let j = at.rem_euclid(s as i64) as usize;
                    let ramp = 240.min(s / 4).max(1);
                    let edge = j.min(s - 1 - j);
                    let w = if edge >= ramp { 1.0 } else { 0.5 - 0.5 * crate::math::cos(PI * (edge as f64 + 0.5) / ramp as f64) };
                    let back_by = (2 * j) as f64 + offset;
                    let g = w * self.fade[c];
                    if driving {
                        early[c] = side.line.read((back_by - lag).max(0.0), &self.table) * g;
                    }
                    raw[c] = side.line.read(back_by.max(0.0), &self.table) * g;
                } else {
                    if driving {
                        early[c] = side.head.read(&side.line, offset - lag, &self.table);
                    }
                    raw[c] = side.head.read(&side.line, offset, &self.table);
                }
            }
            let (mut driven, mut ready) = ([0.0; 2], 0.0);
            if driving {
                // It hears a while before it is blended in, so it never starts empty.
                let out = self.saturator.run(F2::new(early[0], early[1]), gain);
                driven = [out.a(), out.b()];
                self.saturator.warm = (self.saturator.warm + 1).min(WARM + 480);
                ready = self.saturator.warm.saturating_sub(WARM) as f64 / 480.0;
            }
            for c in 0..2 {
                let side = &mut self.sides[c];
                let mut y = raw[c];
                if driving && side.head.target() > lag + 16.0 {
                    y += amount * ready * (driven[c] - y);
                }
                if self.low > 0.0 {
                    y = side.low.high(y, self.low);
                }
                if self.high < 1.0 {
                    y = side.high.low(y, self.high);
                }
                // Freeze loops exactly what was stored.
                heard[c] = y + hold * (raw[c] - y);
                side.head.step();
            }
            let fb = io.ramp(FEEDBACK, i);
            let fb = fb + hold * (1.0 - fb);
            back[0] = fb * heard[0];
            back[1] = fb * heard[1];
            let (l, r) = (io.left[i] as f64 * (1.0 - hold), io.right[i] as f64 * (1.0 - hold));
            let push = if mode == PING_PONG { [(l + r) * 0.5 + back[1], back[0]] } else { [l + back[0], r + back[1]] };
            for c in 0..2 {
                self.sides[c].line.push(push[c]);
            }
            let still = l == 0.0 && r == 0.0 && raw.iter().chain(&push).all(|v| v.abs() < NOTHING);
            self.quiet = if still { self.quiet.saturating_add(1) } else { 0 };
            let width = io.ramp(WIDTH, i);
            let mid = (heard[0] + heard[1]) * 0.5;
            let side = (heard[0] - heard[1]) * 0.5 * width;
            wet[0][i] = flush(mid + side);
            wet[1][i] = flush(mid - side);
        }

        self.duck.run(p, &mut wet, &lead, n, io.frame);
        let listening = p.get(DUCK + super::reverb::space::DUCK_CONTROLS - 1) >= 0.5;
        let dry = if p.get(DRY) >= 0.5 && !listening { 1.0 } else { 0.0 };
        for i in 0..n {
            let db = io.ramp(AMOUNT, i);
            let g = if db <= -60.0 { 0.0 } else { gain_fast(db) };
            io.left[i] = (io.left[i] as f64 * dry + wet[0][i] * g) as f32;
            io.right[i] = (io.right[i] as f64 * dry + wet[1][i] * g) as f32;
        }
        io.meters[0] = self.duck.duck_db() as f32;
        io.meters[1] = self.duck.clear_db() as f32;
        io.meters[2] = (self.times[0] * 1000.0 / RATE) as f32;
        io.meters[3] = (self.times[1] * 1000.0 / RATE) as f32;
        #[cfg(test)]
        super::reverb::space::planted::spoil(io);
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let mut t = Delay {
        sides: [Loop::new(), Loop::new()],
        saturator: Saturator::new(),
        quiet: 0,
        resting: false,
        table: sinc_table(),
        duck: Duck::new(DUCK),
        low: 0.0,
        high: 1.0,
        freeze: -1.0,
        stretch: [0; 2],
        fade: [1.0; 2],
        times: [0.0; 2],
    };
    t.update(params);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:delay",
    version: 1,
    label: "Delay",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: &["duck_db", "clear_db", "time_l_ms", "time_r_ms"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make,
}];

#[cfg(test)]
mod tests {
    use super::super::reverb::space::planted::{self, plant, Fault};
    use super::*;
    use crate::testkit::*;

    const KIND: &str = "paw:delay";
    const NEUTRAL: &str = r#"{"amount_db":-60}"#;
    const BUSY: &str = r#"{"note":"1/16","feedback":0.6,"mode":"ping_pong","loop_drive_db":12,"drift_cents":8,"duck_db":9,"clear":0.6,"amount_db":-3}"#;
    const SHORT: &str = r#"{"sync":false,"time_ms":20,"feedback":0.3,"amount_db":0,"loop_drive_db":6}"#;

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        plant(Fault::None);
        check_bypass(KIND, BUSY).unwrap();
        let x = noise(24_000, 1, -6.0);
        let run = render(&one_tool(KIND, BUSY, "", false), &[("T", &x)], 24_000, Options::default()).unwrap();
        assert!(max_difference(run.post("T"), &x).0 > 0.01);

        check_neutral(KIND, NEUTRAL).unwrap();
        plant(Fault::Uneven);
        check_neutral(KIND, NEUTRAL).unwrap_err();

        plant(Fault::None);
        check_delay(KIND, NEUTRAL).unwrap();
        plant(Fault::Late);
        check_delay(KIND, NEUTRAL).unwrap_err();

        plant(Fault::None);
        check_start_position(KIND, BUSY).unwrap();
        plant(Fault::Leftover);
        check_start_position(KIND, BUSY).unwrap_err();

        plant(Fault::None);
        check_bad_input(KIND, SHORT, 144_000).unwrap();
        plant(Fault::Hiss);
        check_bad_input(KIND, SHORT, 144_000).unwrap_err();

        for (control, from, to) in [("amount_db", -40.0, 6.0), ("feedback", 0.0, 1.0), ("width", 0.0, 2.0), ("loop_drive_db", 0.0, 24.0), ("time_ms", 20.0, 200.0), ("duck_db", 0.0, 30.0)] {
            plant(Fault::None);
            check_sweep(KIND, r#"{"sync":false,"time_ms":100,"amount_db":-6}"#, control, from, to).unwrap_or_else(|e| panic!("{control}: {e}"));
        }
        // Wet only: a held loop no longer lines up with the dry sound.
        check_sweep(KIND, r#"{"sync":false,"time_ms":100,"dry":false,"amount_db":-6}"#, "freeze", 0.0, 1.0).unwrap();
        plant(Fault::Stepped(AMOUNT, 12.0));
        check_sweep(KIND, r#"{"sync":false,"time_ms":100,"dry":false,"amount_db":0}"#, "amount_db", -40.0, 6.0).unwrap_err();
        plant(Fault::None);
    }

    #[test]
    fn playing_asks_for_no_memory() {
        plant(Fault::None);
        planted::check_allocations(&DEFS[0], BUSY).unwrap();
        plant(Fault::Allocates);
        let found = planted::check_allocations(&DEFS[0], BUSY).unwrap_err();
        assert!(found.starts_with("playing"), "{found}");
        plant(Fault::None);
    }

    #[test]
    fn the_piece_length_never_changes_the_sound() {
        let def = &DEFS[0];
        let params = planted::params(def, &[("note", 4.0), ("mode", 1.0), ("feedback", 0.7), ("loop_drive_db", 12.0), ("drift_cents", 12.0), ("clear", 0.8), ("duck_db", 9.0), ("amount_db", 0.0)], &[]);
        planted::check_pieces(&mut || (def.make)(&params), &params).unwrap();
        planted::check_pieces(&mut || Box::new(planted::PerCall(0)), &params).unwrap_err();
    }

    #[test]
    fn resting_on_silence_changes_nothing() {
        plant(Fault::None);
        let def = &DEFS[0];
        let params = planted::params(def, &[("sync", 0.0), ("time_ms", 90.0), ("feedback", 0.5), ("loop_drive_db", 12.0), ("duck_db", 9.0), ("clear", 0.6), ("amount_db", 0.0)], &[]);
        planted::check_rest(&mut || (def.make)(&params), &params, 1200000).unwrap();
        let found = planted::check_rest(&mut || Box::new(planted::Eager((def.make)(&params))), &params, 1200000).unwrap_err();
        assert!(found.starts_with("resting changes"), "{found}");
    }
}
