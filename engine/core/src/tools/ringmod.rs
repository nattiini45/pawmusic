//! `paw:ringmod`: tremolo and ring modulation, in time with the song.
//!
//! Ring modulation multiplies the sound by an oscillator four times
//! oversampled (`over.rs`), so the sum tones above half the rate are filtered
//! instead of folding back. Corners of the carrier are band-limited steps.

use super::chorus::motion::{self, blep, frac, hush, shape, sine, Clock, Switch, NOTES, NOTE_QUARTERS, SHAPES};
use super::drive::over::{self, Downsampler, Lane, Upsampler, F2};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, RATE};

const MODE: usize = 0;
const DEPTH: usize = 1;
const SYNC: usize = 2;
const NOTE: usize = 3;
const RATE_HZ: usize = 4;
const FREQ: usize = 5;
const SHAPE: usize = 6;
const EDGE: usize = 7;
const STEREO: usize = 8;

const TREMOLO: usize = 0;
const RING: usize = 1;
const OS: usize = 4;

const CONTROLS: &[Control] = &[
    Control::choice("mode", "Mode", &["tremolo", "ring"], TREMOLO, "Tremolo moves the volume in time; ring multiplies by a tone for metallic sounds."),
    Control::linear("depth_pct", "Depth", "%", 0.0, 100.0, 60.0, 1.0, "How much of the effect; 0 changes nothing."),
    Control::switch("sync", "Follow tempo", true, "Tremolo speed is a note value of the song instead of Hz.").fixed(),
    Control::choice("note", "Note", NOTES, 3, "One tremolo cycle lasts this long with Follow tempo on.").fixed(),
    Control::log("rate_hz", "Speed", "Hz", 0.1, 30.0, 5.0, 0.1, "Tremolo cycles per second with Follow tempo off.").fixed(),
    Control::log("freq_hz", "Tone", "Hz", 1.0, 8000.0, 220.0, 1.0, "Ring mode: the frequency of the tone it multiplies by.").fixed(),
    Control::choice("shape", "Shape", SHAPES, 0, "The waveform of the movement or the tone."),
    Control::log("edge_ms", "Edge", "ms", 0.5, 30.0, 4.0, 0.1, "Tremolo: how long the jumps of square and saw shapes take."),
    Control::linear("stereo_deg", "Stereo offset", "°", 0.0, 180.0, 0.0, 1.0, "How far the right side runs ahead; 180 swaps the sides."),
];

/// The carrier at phase `t` (cycles), rising `dt` per sample, band-limited.
#[inline(always)]
fn carrier(kind: usize, t: f64, dt: f64) -> f64 {
    let t = frac(t);
    match kind {
        0 => sine(t),
        // A triangle's corners fall away fast enough to need no correction here.
        1 => 1.0 - 4.0 * (frac(t + 0.25) - 0.5).abs(),
        2 => motion::pulse(t, dt, 0.5),
        3 => motion::saw(t, dt),
        _ => -(2.0 * t - 1.0 - blep(t, dt)),
    }
}

struct RingMod {
    up: Upsampler<F2>,
    down: Downsampler<F2>,
    /// The untouched sound, in time with the oversampler.
    dry: [Vec<f64>; 2],
    at: usize,
    clock: Clock,
    mode: Switch,
    quiet: u32,
}

impl Tool for RingMod {
    fn latency(&self) -> usize {
        over::latency(OS)
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover) {
            self.clock.nudge();
            return;
        }
        self.up.reset();
        self.down.reset();
        for c in &mut self.dry {
            c.fill(0.0);
        }
        self.at = 0;
        self.clock.reset();
        self.mode.reset();
        self.quiet = 0;
    }
    fn settled(&self) -> bool {
        self.quiet > 2048
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let p = io.params;
        let ring = p.get(MODE) as usize == RING;
        let period = if ring {
            RATE / p.get(FREQ)
        } else if p.get(SYNC) >= 0.5 {
            io.quarter * NOTE_QUARTERS[p.get(NOTE) as usize]
        } else {
            RATE / p.get(RATE_HZ)
        };
        self.clock.set(period, io.frame);
        let shape_kind = p.get(SHAPE) as usize;
        let edge = p.get(EDGE) * 0.001 * RATE / period;
        for i in 0..n {
            let (mode, fade, changed) = self.mode.tick(p.get(MODE) as usize);
            if changed {
                self.up.reset();
                self.down.reset();
                self.mode.hold(4 * over::latency(OS) as u32);
            }
            let x = [io.left[i] as f64, io.right[i] as f64];
            self.quiet = if x == [0.0; 2] { self.quiet.saturating_add(1) } else { 0 };
            let len = self.dry[0].len();
            let dry = [self.dry[0][self.at], self.dry[1][self.at]];
            self.dry[0][self.at] = x[0];
            self.dry[1][self.at] = x[1];
            self.at = (self.at + 1) % len;
            let depth = io.ramp(DEPTH, i) * 0.01;
            let offset = io.ramp(STEREO, i) / 360.0;
            let phase = self.clock.phase(io.frame + i as i64);
            let mut y = dry;
            if mode == RING {
                let mut high = [F2::splat(0.0); over::MAX];
                self.up.tick(F2::new(x[0], x[1]), &mut high);
                let dt = 1.0 / (period * OS as f64);
                for (j, v) in high.iter_mut().enumerate().take(OS) {
                    let at = phase + j as f64 * dt;
                    *v = *v * F2::new(carrier(shape_kind, at, dt), carrier(shape_kind, at + offset, dt));
                }
                let out = self.down.tick(&mut high);
                y = [dry[0] + depth * (hush(out.a()) - dry[0]), dry[1] + depth * (hush(out.b()) - dry[1])];
            } else {
                for (c, y) in y.iter_mut().enumerate() {
                    let lfo = shape(shape_kind, phase + c as f64 * offset, edge);
                    *y *= 1.0 - depth * (0.5 - 0.5 * lfo);
                }
            }
            io.left[i] = (dry[0] + fade * (y[0] - dry[0])) as f32;
            io.right[i] = (dry[1] + fade * (y[1] - dry[1])) as f32;
        }
        io.meters[0] = (RATE / period) as f32;
        #[cfg(test)]
        super::reverb::space::planted::spoil(io);
    }
}

fn make(_params: &Params) -> Box<dyn Tool> {
    let late = over::latency(OS);
    Box::new(RingMod { up: Upsampler::new(OS), down: Downsampler::new(OS), dry: [vec![0.0; late], vec![0.0; late]], at: 0, clock: Clock::default(), mode: Switch::default(), quiet: 0 })
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:ringmod",
    version: 1,
    label: "Tremolo and ring",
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
        for mode in ["tremolo", "ring"] {
            let base = format!(r#"{{"mode":"{mode}"}}"#);
            let busy = format!(r#"{{"mode":"{mode}","depth_pct":100,"shape":"square","stereo_deg":90,"note":"1/16","freq_hz":900}}"#);
            let neutral = format!(r#"{{"mode":"{mode}","depth_pct":0}}"#);
            rules::every(Rules {
                def: &DEFS[0],
                neutral: None,
                busy: &busy,
                short: &base,
                tail: 1200,
                sweeps: &[("depth_pct", 0.0, 100.0, &base), ("stereo_deg", 0.0, 180.0, &base), ("edge_ms", 0.5, 30.0, &base)],
                slow_sweeps: &[("mode", 0.0, 1.0, &base), ("shape", 0.0, 2.0, &base)],
                stepped: (DEPTH, "depth_pct", 0.0, 100.0, &base),
            });
            // Delayed by the oversampler, so nothing but the delay is left at depth 0.
            let x = crate::testkit::noise(9600, 2, -6.0);
            let run = crate::testkit::render(&crate::testkit::one_tool("paw:ringmod", &neutral, "", false), &[("T", &x)], 9600, Default::default()).unwrap();
            assert!(crate::testkit::max_difference(run.post("T"), &x).0 < 1e-6, "depth 0 changes nothing");
            assert_eq!(run.stem_latency, over::latency(OS));
            rules::pieces(&DEFS[0], &[("mode", if mode == "ring" { 1.0 } else { 0.0 }), ("depth_pct", 80.0), ("shape", 3.0), ("stereo_deg", 45.0)]);
        }
    }

    /// The level of the tone at `hz` against a full one, in dB, over a second.
    fn tone(y: &[f32], hz: f64) -> f64 {
        let y = &y[24_000..72_000];
        let (mut re, mut im) = (0.0, 0.0);
        for (i, v) in y.iter().enumerate() {
            let a = 2.0 * std::f64::consts::PI * hz * i as f64 / RATE;
            re += *v as f64 * a.cos();
            im += *v as f64 * a.sin();
        }
        20.0 * (2.0 * (re * re + im * im).sqrt() / y.len() as f64 + 1e-12).log10()
    }

    #[test]
    fn the_side_tones_are_where_multiplying_puts_them() {
        use crate::testkit::{one_tool, render, sine, Options};
        let x = sine(96_000, 1000.0, -6.0);
        let out = |params: &str| render(&one_tool("paw:ringmod", params, r#""auto_level":false"#, false), &[("T", &x)], 96_000, Options::default()).unwrap().post("T")[0].clone();
        // Sum and difference, each half the input, and the input itself gone.
        let sides = |y: &[f32], lo: f64, hi: f64, at: f64| (tone(y, lo) - at).abs() < 0.2 && (tone(y, hi) - at).abs() < 0.2;
        let ring = out(r#"{"mode":"ring","freq_hz":220,"depth_pct":100}"#);
        println!("ring: 780 {:.2} dB, 1220 {:.2} dB, 1000 {:.1} dB", tone(&ring, 780.0), tone(&ring, 1220.0), tone(&ring, 1000.0));
        assert!(sides(&ring, 780.0, 1220.0, -12.02) && tone(&ring, 1000.0) < -80.0);
        // A pitch shift has one of the two only.
        let shifted = sine(96_000, 1220.0, -12.02);
        assert!(!sides(&shifted[0], 780.0, 1220.0, -12.02));
        // Tremolo keeps the input and adds a quarter of the depth each side.
        let trem = out(r#"{"mode":"tremolo","sync":false,"rate_hz":5,"depth_pct":60}"#);
        println!("tremolo: 995 {:.2} dB, 1000 {:.2} dB, 1005 {:.2} dB", tone(&trem, 995.0), tone(&trem, 1000.0), tone(&trem, 1005.0));
        let side = -6.0 + 20.0 * (0.6f64 / 4.0).log10();
        assert!(sides(&trem, 995.0, 1005.0, side), "{side}");
    }
}
