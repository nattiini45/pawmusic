//! `paw:strip`: trim, polarity, swap, per-side delay, bass mono, width and mono,
//! in that order. Everything is plain arithmetic, so neutral settings pass the
//! sound through sample for sample. Bass mono splits mid and side with a fourth
//! order Linkwitz-Riley crossover (1976): the side keeps only what is above the
//! frequency, and the mid gets the same phase shift so the picture stays put.

use crate::math::{flush, gain_fast, round, tan, PI};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE, TURNS};

/// The processor's own square root: exact by the IEEE rules, so every host gets
/// the same bits, and far cheaper than the library's in WebAssembly.
fn sqrt(x: f64) -> f64 {
    x.sqrt()
}

const TRIM: usize = 0;
const WIDTH: usize = 1;
const MONO: usize = 2;
const SWAP: usize = 3;
const POLARITY_L: usize = 4;
const POLARITY_R: usize = 5;
const DELAY_L_MS: usize = 6;
const DELAY_R_MS: usize = 7;
const DELAY_L: usize = 8;
const DELAY_R: usize = 9;
const BASS_MONO: usize = 10;
const OUTPUT: usize = 11;

const MAX_MS: f64 = 100.0;
const MAX_SAMPLES: f64 = 4800.0;
const LINE: usize = 16384;
/// Silent samples after which the delays hold nothing and the meter rests.
const REST: usize = 48000;
/// Switches and delay changes fade over 10 ms.
const FADE: f64 = 1.0 / 480.0;

const CONTROLS: &[Control] = &[
    Control::linear("trim_db", "Trim", "dB", -48.0, 24.0, 0.0, 0.1, "Level going into the strip."),
    Control::linear("width_pct", "Width", "%", 0.0, 200.0, 100.0, 1.0, "0 is mono, 100 as recorded, 200 doubles the sides."),
    Control::switch("mono", "Mono", false, "Folds both sides to their average."),
    Control::switch("swap", "Swap sides", false, "Left goes right and right goes left."),
    Control::switch("polarity_l", "Flip left", false, "Turns the left side's polarity over."),
    Control::switch("polarity_r", "Flip right", false, "Turns the right side's polarity over."),
    Control::linear("delay_l_ms", "Left delay", "ms", 0.0, MAX_MS, 0.0, 0.01, "Holds the left side back, rounded to a sample."),
    Control::linear("delay_r_ms", "Right delay", "ms", 0.0, MAX_MS, 0.0, 0.01, "Holds the right side back, rounded to a sample."),
    Control::linear("delay_l_samples", "Left delay in samples", "samples", 0.0, MAX_SAMPLES, 0.0, 1.0, "Added to the left delay in ms."),
    Control::linear("delay_r_samples", "Right delay in samples", "samples", 0.0, MAX_SAMPLES, 0.0, 1.0, "Added to the right delay in ms."),
    Control::linear("bass_mono_hz", "Mono below", "Hz", 0.0, 500.0, 0.0, 1.0, "Below this frequency both sides carry the same sound; 0 is off."),
    Control::linear("output_db", "Output level", "dB", -48.0, 24.0, 0.0, 0.1, "Level coming out of the strip."),
];

/// Ends a tail: both states of a filter drop to zero together. Zeroing one of
/// them alone would leave a low filter creeping for seconds.
#[inline]
fn rest(s: &mut [f64; 2]) {
    if s[0].abs() < 1e-18 && s[1].abs() < 1e-18 {
        *s = [0.0; 2];
    }
}

/// Second-order Butterworth, low and high output.
#[derive(Clone, Copy, Default)]
struct Split {
    s: [f64; 2],
}

impl Split {
    #[inline]
    fn tick(&mut self, a: &[f64; 3], x: f64) -> (f64, f64) {
        let v3 = x - self.s[1];
        let v1 = a[0] * self.s[0] + a[1] * v3;
        let v2 = self.s[1] + a[1] * self.s[0] + a[2] * v3;
        self.s = [2.0 * v1 - self.s[0], 2.0 * v2 - self.s[1]];
        (v2, x - core::f64::consts::SQRT_2 * v1 - v2)
    }
}

/// Lets a test run the strip without rests, and count the ones it would take.
#[cfg(test)]
pub(crate) mod rests {
    use std::cell::Cell;
    thread_local! {
        pub static REFUSED: Cell<bool> = const { Cell::new(false) };
        pub static TAKEN: Cell<usize> = const { Cell::new(0) };
    }
}

struct Strip {
    line: [Vec<f32>; 2],
    at: usize,
    delay: [usize; 2],
    from: [usize; 2],
    fade: [f64; 2],
    /// Smoothed switches: mono, swap, flip left, flip right, bass mono.
    switches: [f64; 5],
    fresh: bool,
    coefficients: [f64; 3],
    bass_hz: f64,
    /// Mid low low, mid high high, side high high.
    splits: [[Split; 2]; 3],
    /// How far bass mono was in at each sample of the last piece worked out.
    ran: [f64; CHUNK],
    /// See `Tool::unchanged`: per asked sound and side, the low and the high pass.
    turns: [[[[Split; 2]; 2]; 2]; TURNS],
    /// Smoothed left*right, left², right².
    energy: [f64; 3],
    /// Where the settings want the delays and switches.
    aim: ([usize; 2], [f64; 5]),
    /// Silent samples taken in since the last sound.
    still: usize,
}

impl Strip {
    fn targets(p: &Params) -> ([usize; 2], [f64; 5]) {
        let side = |ms: usize, samples: usize| (round(p.get(ms) * RATE / 1000.0) + round(p.get(samples))) as usize;
        let on = |c: usize| if p.get(c) >= 0.5 { 1.0 } else { 0.0 };
        (
            [side(DELAY_L_MS, DELAY_L), side(DELAY_R_MS, DELAY_R)],
            [on(MONO), on(SWAP), on(POLARITY_L), on(POLARITY_R), if p.get(BASS_MONO) > 0.0 { 1.0 } else { 0.0 }],
        )
    }
}

impl Tool for Strip {
    fn reset(&mut self) {
        for c in &mut self.line {
            c.fill(0.0);
        }
        self.at = 0;
        self.splits = Default::default();
        self.ran = [0.0; CHUNK];
        self.turns = Default::default();
        self.energy = [0.0; 3];
        self.fade = [1.0; 2];
        self.still = 0;
        self.fresh = true;
    }

    fn settled(&self) -> bool {
        #[cfg(test)]
        if rests::REFUSED.get() {
            return false;
        }
        let (delay, switches) = self.aim;
        let quiet = |s: &Split| s.s == [0.0; 2];
        let rested = !self.fresh
            && self.still >= REST
            && self.delay == delay
            && self.fade.iter().all(|&f| f >= 1.0)
            && self.switches == switches
            && self.ran.iter().all(|&v| v == self.switches[4])
            && (self.switches[4] == 0.0 || self.splits.iter().flatten().all(quiet));
        #[cfg(test)]
        if rested {
            rests::TAKEN.set(rests::TAKEN.get() + 1);
        }
        rested
    }

    fn update(&mut self, p: &Params) {
        self.aim = Self::targets(p);
        let hz = p.get(BASS_MONO);
        // When switched off the last frequency stays while it fades out.
        if hz > 0.0 && hz != self.bass_hz {
            self.bass_hz = hz;
            let g = tan(PI * hz.max(10.0) / RATE);
            let a1 = 1.0 / (1.0 + g * (g + core::f64::consts::SQRT_2));
            self.coefficients = [a1, g * a1, g * g * a1];
        }
    }

    fn unchanged(&mut self, slot: usize, piece: &mut [[f32; CHUNK]; 2], n: usize) -> bool {
        if self.aim.1[4] == 0.0 && self.ran.iter().all(|&v| v == 0.0) {
            return false;
        }
        let a = &self.coefficients;
        for c in 0..2 {
            let [low_pass, high_pass] = &mut self.turns[slot][c];
            for i in 0..n {
                let x = piece[c][i] as f64;
                let low = low_pass[0].tick(a, x).0;
                let low = low_pass[1].tick(a, low).0;
                let high = high_pass[0].tick(a, x).1;
                let high = high_pass[1].tick(a, high).1;
                piece[c][i] = (x + (low + high - x) * self.ran[i]) as f32;
            }
            low_pass.iter_mut().chain(high_pass.iter_mut()).for_each(|s| rest(&mut s.s));
        }
        true
    }

    fn process(&mut self, io: &mut Io) {
        let (delay, switches) = Self::targets(io.params);
        if self.fresh {
            self.delay = delay;
            self.from = delay;
            self.switches = switches;
            self.fresh = false;
        }
        let silent = io.left.iter().chain(io.right.iter()).all(|&v| v == 0.0);
        self.still = if silent { self.still.saturating_add(io.len()) } else { 0 };
        // A second of silence: nothing left to compare.
        if self.still >= REST {
            self.energy = [0.0; 3];
        }
        for i in 0..io.len() {
            for k in 0..5 {
                let d = switches[k] - self.switches[k];
                self.switches[k] += d.clamp(-FADE, FADE);
                if (switches[k] - self.switches[k]).abs() < 1e-9 {
                    self.switches[k] = switches[k];
                }
            }
            let [mono, swap, flip_l, flip_r, bass] = self.switches;
            self.ran[i] = bass;
            let trim = gain_fast(io.ramp(TRIM, i));
            let mut x = [io.left[i] as f64 * trim, io.right[i] as f64 * trim];
            x[0] *= 1.0 - 2.0 * flip_l;
            x[1] *= 1.0 - 2.0 * flip_r;
            if swap > 0.0 {
                let [l, r] = x;
                x = [l + (r - l) * swap, r + (l - r) * swap];
            }
            for c in 0..2 {
                self.line[c][self.at] = x[c] as f32;
                if self.fade[c] >= 1.0 && delay[c] != self.delay[c] {
                    self.from[c] = self.delay[c];
                    self.delay[c] = delay[c];
                    self.fade[c] = 0.0;
                }
                let read = |d: usize| self.line[c][(self.at + LINE - d) % LINE] as f64;
                if self.delay[c] > 0 || self.fade[c] < 1.0 {
                    let new = read(self.delay[c]);
                    x[c] = if self.fade[c] < 1.0 {
                        self.fade[c] = (self.fade[c] + FADE).min(1.0);
                        let old = read(self.from[c]);
                        old + (new - old) * self.fade[c]
                    } else {
                        new
                    };
                }
            }
            self.at = (self.at + 1) % LINE;
            let width = io.ramp(WIDTH, i) * 0.01 * (1.0 - mono);
            if bass > 0.0 || width != 1.0 {
                let mut mid = (x[0] + x[1]) * 0.5;
                let mut side = (x[0] - x[1]) * 0.5;
                if bass > 0.0 {
                    let a = &self.coefficients;
                    let low = self.splits[0][0].tick(a, mid).0;
                    let low = self.splits[0][1].tick(a, low).0;
                    let high = self.splits[1][0].tick(a, mid).1;
                    let high = self.splits[1][1].tick(a, high).1;
                    mid += (low + high - mid) * bass;
                    let top = self.splits[2][0].tick(a, side).1;
                    let top = self.splits[2][1].tick(a, top).1;
                    side += (top - side) * bass;
                }
                side *= width;
                x = [mid + side, mid - side];
            }
            let out = gain_fast(io.ramp(OUTPUT, i));
            let (l, r) = (x[0] * out, x[1] * out);
            for (e, v) in self.energy.iter_mut().zip([l * r, l * l, r * r]) {
                *e = flush(*e + 0.0002 * (v - *e));
            }
            io.left[i] = l as f32;
            io.right[i] = r as f32;
        }
        let last = self.ran[io.len() - 1];
        self.ran[io.len()..].fill(last);
        for split in self.splits.iter_mut().flatten() {
            rest(&mut split.s);
        }
        let power = self.energy[1] * self.energy[2];
        io.meters[0] = if power > 1e-20 { (self.energy[0] / sqrt(power)).clamp(-1.0, 1.0) as f32 } else { 0.0 };
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let mut strip = Strip {
        line: [vec![0.0; LINE], vec![0.0; LINE]],
        at: 0,
        delay: [0; 2],
        from: [0; 2],
        fade: [1.0; 2],
        switches: [0.0; 5],
        fresh: true,
        coefficients: [0.0; 3],
        bass_hz: 0.0,
        splits: Default::default(),
        ran: [0.0; CHUNK],
        turns: Default::default(),
        energy: [0.0; 3],
        aim: ([0; 2], [0.0; 5]),
        still: 0,
    };
    strip.update(params);
    Box::new(strip)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:strip",
    version: 1,
    label: "Strip",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["correlation"],
    auto: Auto::NONE,
    make,
}];

#[cfg(test)]
mod tests {
    use crate::testkit::*;

    #[test]
    fn resting_through_silence_changes_no_sample() {
        use super::rests;

        let burst = noise(24000, 11, -12.0);
        let x = stereo(240_000, |i| match i {
            0..24000 => (burst[0][i], burst[1][i]),
            216_000.. => (burst[0][i - 216_000], burst[1][i - 216_000]),
            _ => (0.0, 0.0),
        });
        // With a filter, and with a long delay alone.
        for params in [r#"{"width_pct":140,"swap":true,"polarity_l":true,"delay_r_ms":7,"bass_mono_hz":120}"#, r#"{"delay_l_ms":100}"#] {
            let song = one_tool("paw:strip", params, "", false);
            let run = |refused: bool| {
                rests::REFUSED.set(refused);
                rests::TAKEN.set(0);
                let out = render(&song, &[("T", &x)], x[0].len(), Options::default()).unwrap().post("T").clone();
                (out, rests::TAKEN.get())
            };
            let (awake, _) = run(true);
            let (rested, taken) = run(false);
            assert!(taken > 1000, "rested only {taken} times");
            assert!(awake[0][220_000..].iter().any(|v| v.abs() > 0.02));
            assert!(rested == awake, "{params}: a rest changed the sound");
        }
    }

    #[test]
    fn strip_keeps_every_tool_rule() {
        let busy = r#"{"trim_db":-3,"width_pct":140,"swap":true,"polarity_l":true,"delay_r_ms":7,"bass_mono_hz":120}"#;
        check_bypass("paw:strip", busy).unwrap();
        check_neutral("paw:strip", "{}").unwrap();
        check_delay("paw:strip", "{}").unwrap();
        check_start_position("paw:strip", busy).unwrap();
        check_bad_input("paw:strip", busy, 24000).unwrap();
        check_sweep("paw:strip", "{}", "width_pct", 0.0, 200.0).unwrap();
        check_sweep("paw:strip", "{}", "trim_db", -48.0, 0.0).unwrap();
        for switch in ["mono", "swap", "polarity_l"] {
            check_sweep("paw:strip", "{}", switch, 0.0, 1.0).unwrap();
        }
        check_sweep("paw:strip", "{}", "delay_l_ms", 0.0, 3.0).unwrap();
        check_sweep("paw:strip", "{}", "bass_mono_hz", 0.0, 300.0).unwrap();
        assert!(check_neutral("paw:strip", r#"{"width_pct":101}"#).is_err());
    }
}
