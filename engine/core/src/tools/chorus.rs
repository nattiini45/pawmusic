//! `paw:chorus`: chorus, flanger, phaser and doubler, in time with the song when
//! asked.
//!
//! Moving delay lines follow J. Dattorro, "Effect design, part 2: delay-line
//! modulation and chorus" (JAES 1997), read with the windowed-sinc fraction of
//! `space.rs`. The phaser is a chain of first-order all passes with feedback
//! (J. O. Smith, "Physical Audio Signal Processing", 2010). Everything that moves
//! is computed from the song position, so Live and the export move alike.

#[path = "motion.rs"]
pub mod motion;

use motion::{along, cell, drift, hush, sine, warp, Clock, Svf, Switch, NOTES, NOTE_QUARTERS};

use super::reverb::space::{sinc_table, Line};
use crate::math::{exp2_fast, flush};
use core::f64::consts::PI;
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE};

const MODE: usize = 0;
const AMOUNT: usize = 1;
const SYNC: usize = 2;
const NOTE: usize = 3;
const RATE_HZ: usize = 4;
const DEPTH: usize = 5;
const FEEDBACK: usize = 6;
const TIME: usize = 7;
const VOICES: usize = 8;
const SPREAD: usize = 9;
const LOW: usize = 10;
const HIGH: usize = 11;
const STAGES: usize = 12;

const CHORUS: usize = 0;
const FLANGER: usize = 1;
const PHASER: usize = 2;
const DOUBLER: usize = 3;
const MODES: &[&str] = &["chorus", "flanger", "phaser", "doubler"];
const STAGE_NAMES: &[&str] = &["4", "6", "8", "12"];
const STAGE_COUNT: [usize; 4] = [4, 6, 8, 12];
const MOST_VOICES: usize = 4;
const MOST_STAGES: usize = 12;
/// The longest delay: the doubler's last voice at four times its length.
const LONGEST: usize = 9600;

const CONTROLS: &[Control] = &[
    Control::choice("mode", "Movement", MODES, CHORUS, "Chorus thickens, flanger sweeps a comb, phaser sweeps notches, doubler adds loose copies."),
    Control::linear("amount_pct", "Amount", "%", 0.0, 200.0, 100.0, 1.0, "How much of the effect; moves its level, depth and feedback together. 0 changes nothing."),
    Control::switch("sync", "Follow tempo", false, "The movement is a note value of the song instead of a speed in Hz.").fixed(),
    Control::choice("note", "Note", NOTES, 10, "One sweep lasts this long with Follow tempo on.").fixed(),
    Control::log("rate_hz", "Rate", "Hz", 0.02, 10.0, 0.5, 0.01, "Sweeps per second with Follow tempo off.").fixed(),
    Control::linear("depth_pct", "Depth", "%", 0.0, 100.0, 50.0, 1.0, "How far the movement reaches."),
    Control::linear("feedback_pct", "Feedback", "%", -95.0, 95.0, 35.0, 1.0, "Flanger and phaser: how much goes round again; below 0 it is turned upside down."),
    Control::log("time_pct", "Length", "%", 25.0, 400.0, 100.0, 1.0, "Scales the delay; for the phaser a longer length sweeps lower."),
    Control::linear("voices", "Voices", "", 1.0, 4.0, 3.0, 1.0, "Chorus and doubler: how many copies."),
    Control::linear("spread_pct", "Spread", "%", 0.0, 100.0, 70.0, 1.0, "How differently the two sides move."),
    Control::log("low_hz", "Only above", "Hz", 20.0, 2000.0, 120.0, 1.0, "The effect leaves the sound below this alone."),
    Control::log("high_hz", "Only below", "Hz", 500.0, 20000.0, 20000.0, 1.0, "The effect leaves the sound above this alone."),
    Control::choice("stages", "Stages", STAGE_NAMES, 1, "Phaser: how many all passes, two for every notch."),
];

/// The voices' delays in ms, and the phase each starts its sweep at.
const CHORUS_MS: [f64; MOST_VOICES] = [9.0, 14.0, 11.5, 17.0];
const DOUBLER_MS: [f64; MOST_VOICES] = [19.0, 27.0, 35.0, 43.0];
const VOICE_PHASE: [f64; MOST_VOICES] = [0.0, 0.5, 0.25, 0.75];
const PAN: [f64; MOST_VOICES] = [-1.0, 1.0, -0.6, 0.6];

/// The movement of voice `v` on side `c` at `phase` cycles, in -1..1.
fn swing_at(mode: usize, spread: f64, v: usize, c: usize, phase: f64) -> f64 {
    match mode {
        CHORUS => sine(phase + VOICE_PHASE[v] + c as f64 * 0.25 * spread),
        DOUBLER => drift((v * 2 + c) as u64 + 11, phase * 4.0 + VOICE_PHASE[v]),
        _ => sine(phase + c as f64 * 0.5 * spread),
    }
}

/// The delay of a chorus or doubler voice, in ms.
#[inline(always)]
fn voice_ms(mode: usize, v: usize, c: usize, swing: f64, depth: f64, time: f64, spread: f64) -> f64 {
    let (base, sweep) = if mode == CHORUS { (CHORUS_MS[v], 3.5) } else { (DOUBLER_MS[v], 4.0) };
    let base = base * if c == 1 { 1.0 + 0.08 * spread } else { 1.0 };
    (base + sweep * depth * swing) * time
}

/// 0.25 ms at the top of the flanger's sweep, up to 8 ms at full depth.
#[inline(always)]
fn flanger_ms(swing: f64, depth: f64, time: f64) -> f64 {
    time * 0.25 * exp2_fast(depth * 2.5 * (1.0 + swing))
}

/// Where the phaser's all passes turn a quarter, in Hz.
#[inline(always)]
fn phaser_hz(swing: f64, depth: f64, time: f64) -> f64 {
    ((700.0 / time) * exp2_fast(depth * 2.5 * swing)).min(18000.0)
}

/// The frequencies of the columns of the flanger's and the phaser's picture.
pub const PICTURE_HZ: (f64, f64, usize) = (40.0, 16000.0, 96);

/// The picture of the movement at each of `phases` (in cycles). Chorus and
/// doubler give twelve values a phase: the delay in ms of each of four voices on
/// the left and the right, then each voice's level. Flanger and phaser give the
/// change of level in dB at each of `PICTURE_HZ` on the left side.
pub fn picture(p: &Params, phases: &[f64]) -> (usize, Vec<f64>) {
    let mode = p.get(MODE) as usize;
    let amount = p.get(AMOUNT) * 0.01;
    let depth = p.get(DEPTH) * 0.01 * (0.5 + 0.5 * amount).min(1.0);
    let time = p.get(TIME) * 0.01;
    let spread = p.get(SPREAD) * 0.01;
    let mut out = Vec::new();
    if mode == CHORUS || mode == DOUBLER {
        let gains: Vec<f64> = (0..MOST_VOICES).map(|v| (p.get(VOICES) - v as f64).clamp(0.0, 1.0)).collect();
        let norm = crate::math::sqrt(gains.iter().map(|g| g * g).sum::<f64>().max(1.0));
        let level = amount * if mode == CHORUS { 0.75 } else { 0.8 };
        for &phase in phases {
            for v in 0..MOST_VOICES {
                for c in 0..2 {
                    out.push(if gains[v] > 0.0 { voice_ms(mode, v, c, swing_at(mode, spread, v, c, phase), depth, time, spread) } else { 0.0 });
                }
            }
            out.extend(gains.iter().map(|g| level * g / norm));
        }
        return (12, out);
    }
    let (low, high, count) = PICTURE_HZ;
    let fb = (p.get(FEEDBACK) * 0.01 * amount.min(1.2)).clamp(-0.95, 0.95);
    let share = amount.min(1.0) * 0.5;
    let stages = STAGE_COUNT[p.get(STAGES) as usize];
    let cuts = [crate::math::tan(PI * p.get(LOW) / RATE), crate::math::tan(PI * p.get(HIGH).min(0.49 * RATE) / RATE)];
    let turn = |angle: f64| (crate::math::cos(angle), crate::math::sin(angle));
    let times = |a: (f64, f64), b: (f64, f64)| (a.0 * b.0 - a.1 * b.1, a.0 * b.1 + a.1 * b.0);
    let over = |a: (f64, f64), b: (f64, f64)| {
        let size = (b.0 * b.0 + b.1 * b.1).max(1e-30);
        ((a.0 * b.0 + a.1 * b.1) / size, (a.1 * b.0 - a.0 * b.1) / size)
    };
    for &phase in phases {
        let swing = swing_at(mode, spread, 0, 0, phase);
        let delay = (flanger_ms(swing, depth, time) * 0.001 * RATE).max(8.0);
        let centre = warp(phaser_hz(swing, depth, time), RATE);
        for i in 0..count {
            let hz = low * crate::math::pow(high / low, i as f64 / (count - 1) as f64);
            let w = 2.0 * PI * hz / RATE;
            // What goes round once, and what of it comes back.
            let loop_ = if mode == FLANGER {
                turn(-w * delay)
            } else {
                let a = (centre - 1.0) / (centre + 1.0);
                let z = turn(-w);
                let one = over((a + z.0, z.1), (1.0 + a * z.0, a * z.1));
                (0..stages).fold((1.0, 0.0), |h, _| times(h, one))
            };
            let back = if mode == FLANGER { (fb * loop_.0, fb * loop_.1) } else { times(turn(-w), (fb * loop_.0, fb * loop_.1)) };
            let wet = over(loop_, (1.0 - back.0, -back.1));
            // The two cuts round the part the effect works on.
            let t = crate::math::tan(PI * hz / RATE);
            let pole = |g: f64| {
                let s = t / g;
                (1.0 - s * s, core::f64::consts::SQRT_2 * s)
            };
            let s = t / cuts[0];
            let part = times(over((-s * s, 0.0), pole(cuts[0])), over((1.0, 0.0), pole(cuts[1])));
            let change = times(part, (share * (wet.0 - 1.0), share * wet.1));
            let y = (1.0 + change.0, change.1);
            out.push(10.0 * crate::math::log10((y.0 * y.0 + y.1 * y.1).max(1e-6)));
        }
    }
    (count, out)
}

struct Chorus {
    lines: [Line; 2],
    table: Vec<f32>,
    high: [Svf; 2],
    low: [Svf; 2],
    pass: [[f64; MOST_STAGES]; 2],
    back: [f64; 2],
    clock: Clock,
    switch: Switch,
    quiet: u32,
    /// The two cut frequencies as they glide, 0 until first heard.
    cuts: [f64; 2],
    glide: f64,
}

impl Chorus {
    fn clear(&mut self) {
        for line in &mut self.lines {
            line.reset();
        }
        self.high.iter_mut().chain(self.low.iter_mut()).for_each(Svf::clear);
        self.pass = [[0.0; MOST_STAGES]; 2];
        self.back = [0.0; 2];
    }

    /// The movement of voice `v` on side `c` at position `at`, in -1..1.
    fn swing(&self, mode: usize, spread: f64, v: usize, c: usize, at: i64) -> f64 {
        swing_at(mode, spread, v, c, self.clock.phase(at))
    }
}

impl Tool for Chorus {
    fn reset(&mut self) {
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover) {
            return;
        }
        self.clear();
        self.clock.reset();
        self.switch.reset();
        self.quiet = 0;
        self.cuts = [0.0; 2];
    }
    fn settled(&self) -> bool {
        self.quiet as f64 > RATE
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let p = io.params;
        let period = if p.get(SYNC) >= 0.5 { io.quarter * NOTE_QUARTERS[p.get(NOTE) as usize] } else { RATE / p.get(RATE_HZ) };
        self.clock.set(period, io.frame);
        let wanted = p.get(MODE) as usize + 4 * p.get(STAGES) as usize;
        let spread_now = p.get(SPREAD) * 0.01;
        let (start, into) = cell(io.frame);
        // The movement at both ends of this piece's cell, for the mode that plays.
        let mut ends = [[[0.0f64; 2]; MOST_VOICES]; 2];
        let mut ends_of = usize::MAX;
        for i in 0..n {
            let (key, fade, changed) = self.switch.tick(wanted);
            if changed {
                // The new movement starts empty and comes in once its delays are full.
                self.clear();
                self.switch.hold(LONGEST as u32);
            }
            let (mode, stages) = (key % 4, STAGE_COUNT[key / 4]);
            if ends_of != mode {
                ends_of = mode;
                let voices = if mode == CHORUS || mode == DOUBLER { MOST_VOICES } else { 1 };
                for (c, side) in ends.iter_mut().enumerate() {
                    for (v, voice) in side.iter_mut().enumerate().take(voices) {
                        *voice = [self.swing(mode, spread_now, v, c, start), self.swing(mode, spread_now, v, c, start + CHUNK as i64)];
                    }
                }
            }
            let t = along(into, i);
            let lfo = |c: usize, v: usize| ends[c][v][0] + (ends[c][v][1] - ends[c][v][0]) * t;
            let amount = io.ramp(AMOUNT, i) * 0.01;
            let depth = io.ramp(DEPTH, i) * 0.01 * (0.5 + 0.5 * amount).min(1.0);
            let time = io.ramp(TIME, i) * 0.01;
            let x = [io.left[i] as f64, io.right[i] as f64];
            for (k, control) in [LOW, HIGH].into_iter().enumerate() {
                let target = io.ramp(control, i);
                if self.cuts[k] == 0.0 || (self.cuts[k] - target).abs() < 0.01 {
                    self.cuts[k] = target;
                } else {
                    self.cuts[k] += self.glide * (target - self.cuts[k]);
                }
            }
            let [above_hz, below_hz] = self.cuts;
            let mut part = [0.0; 2];
            for c in 0..2 {
                self.high[c].tune(above_hz, Svf::FLAT, RATE);
                self.low[c].tune(below_hz, Svf::FLAT, RATE);
                let above = self.high[c].tick(x[c]).2;
                part[c] = hush(self.low[c].tick(above).0);
            }
            if x == [0.0; 2] {
                self.quiet = self.quiet.saturating_add(1);
            } else {
                self.quiet = 0;
            }
            let mut y = x;
            match mode {
                FLANGER => {
                    let fb = (io.ramp(FEEDBACK, i) * 0.01 * amount.min(1.2)).clamp(-0.95, 0.95);
                    let share = amount.min(1.0) * 0.5;
                    for c in 0..2 {
                        let ms = flanger_ms(lfo(c, 0), depth, time);
                        let d = (ms * 0.001 * RATE).max(8.0);
                        // The newest sample in the line is one sample old once pushed.
                        let back = self.lines[c].read(d - 1.0, &self.table);
                        self.lines[c].push(part[c] + fb * back);
                        y[c] += share * (back - part[c]);
                    }
                }
                PHASER => {
                    let fb = (io.ramp(FEEDBACK, i) * 0.01 * amount.min(1.2)).clamp(-0.95, 0.95);
                    let share = amount.min(1.0) * 0.5;
                    for c in 0..2 {
                        let w = warp(phaser_hz(lfo(c, 0), depth, time), RATE);
                        let a = (w - 1.0) / (w + 1.0);
                        let mut v = part[c] + fb * self.back[c];
                        for s in self.pass[c].iter_mut().take(stages) {
                            let out = a * v + *s;
                            *s = flush(v - a * out);
                            v = out;
                        }
                        self.back[c] = flush(v);
                        y[c] += share * (v - part[c]);
                    }
                }
                _ => {
                    let voices = io.ramp(VOICES, i);
                    let spread = io.ramp(SPREAD, i) * 0.01;
                    let mut sum = [0.0; 2];
                    let mut power = 0.0;
                    for v in 0..MOST_VOICES {
                        let g = (voices - v as f64).clamp(0.0, 1.0);
                        if g == 0.0 {
                            break;
                        }
                        power += g * g;
                        let pan = PAN[v] * spread;
                        for c in 0..2 {
                            let d = (voice_ms(mode, v, c, lfo(c, v), depth, time, spread) * 0.001 * RATE).max(8.0);
                            let back = self.lines[c].read(d - 1.0, &self.table);
                            let place = if mode == DOUBLER {
                                if c == 0 { 1.0 - pan.max(0.0) } else { 1.0 + pan.min(0.0) }
                            } else {
                                1.0
                            };
                            sum[c] += g * place * back;
                        }
                    }
                    for c in 0..2 {
                        self.lines[c].push(part[c]);
                    }
                    let norm = crate::math::sqrt(power.max(1.0));
                    for c in 0..2 {
                        let v = sum[c] / norm;
                        y[c] += if mode == CHORUS { amount * 0.75 * v - 0.35 * amount.min(1.0) * part[c] } else { amount * 0.8 * v };
                    }
                }
            }
            io.left[i] = (x[0] + fade * (y[0] - x[0])) as f32;
            io.right[i] = (x[1] + fade * (y[1] - x[1])) as f32;
        }
        io.meters[0] = (RATE / self.clock.period()) as f32;
        #[cfg(test)]
        super::reverb::space::planted::spoil(io);
    }
}

fn make(_params: &Params) -> Box<dyn Tool> {
    Box::new(Chorus {
        lines: [Line::new(LONGEST), Line::new(LONGEST)],
        table: sinc_table(),
        high: [Svf::default(); 2],
        low: [Svf::default(); 2],
        pass: [[0.0; MOST_STAGES]; 2],
        back: [0.0; 2],
        clock: Clock::default(),
        switch: Switch::default(),
        quiet: 0,
        cuts: [0.0; 2],
        glide: crate::math::time_coef(80.0, RATE),
    })
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:chorus",
    version: 1,
    label: "Chorus",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["rate_hz"],
    auto: Auto::LEVEL,
    make,
}];

#[cfg(test)]
mod tests {
    use super::motion::rules::{self, Rules};
    use super::*;

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        for (k, mode) in MODES.iter().enumerate() {
            let busy = format!(r#"{{"mode":"{mode}","rate_hz":2,"depth_pct":100,"feedback_pct":70,"voices":4,"amount_pct":150}}"#);
            let base = format!(r#"{{"mode":"{mode}"}}"#);
            let neutral = format!(r#"{{"mode":"{mode}","amount_pct":0}}"#);
            rules::every(Rules {
                def: &DEFS[0],
                neutral: Some(&neutral),
                busy: &busy,
                short: &base,
                tail: 24_000,
                sweeps: &[("amount_pct", 0.0, 200.0, &base), ("depth_pct", 0.0, 100.0, &base), ("feedback_pct", -95.0, 95.0, &base), ("time_pct", 100.0, 110.0, &base), ("voices", 1.0, 4.0, &base), ("spread_pct", 0.0, 100.0, &base)],
                slow_sweeps: &[("low_hz", 20.0, 2000.0, &base), ("high_hz", 500.0, 20000.0, &base), ("mode", k as f64, ((k + 1) % 4) as f64, &base)],
                stepped: (AMOUNT, "amount_pct", 0.0, 200.0, &base),
            });
            rules::pieces(&DEFS[0], &[("mode", k as f64), ("sync", 1.0), ("note", 3.0), ("depth_pct", 100.0), ("voices", 3.0)]);
        }
    }

    /// How much one stretch of the output differs from the next, in dB of the
    /// output, when the input repeats exactly every stretch.
    fn movement(y: &[f32]) -> f64 {
        const P: usize = 8192;
        let y = &y[48_000..];
        let (mut moved, mut all) = (0.0, 0.0);
        for n in 0..y.len() - P {
            moved += (y[n + P] as f64 - y[n] as f64).powi(2);
            all += (y[n] as f64).powi(2);
        }
        10.0 * (moved / all + 1e-20).log10()
    }

    #[test]
    fn every_mode_moves_and_a_static_comb_does_not() {
        use crate::testkit::{noise, one_tool, render, stereo, Options};
        let once = noise(8192, 3, -12.0);
        let x = stereo(192_000, |i| (once[0][i % 8192], once[1][i % 8192]));
        for mode in MODES {
            let song = one_tool("paw:chorus", &format!(r#"{{"mode":"{mode}"}}"#), r#""auto_level":false"#, false);
            let moved = movement(&render(&song, &[("T", &x)], 192_000, Options::default()).unwrap().post("T")[0]);
            println!("{mode}: moves {moved:.1} dB");
            assert!(moved > -20.0, "{mode} {moved}");
        }
        let comb: Vec<f32> = (0..192_000).map(|i| x[0][i] + if i >= 480 { 0.7 * x[0][i - 480] } else { 0.0 }).collect();
        println!("static comb: {:.1} dB", movement(&comb));
        assert!(movement(&comb) < -60.0);
    }
}
