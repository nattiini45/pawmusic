//! `paw:dither`: the last step before a file with fewer bits. Triangular random
//! noise of one step each way (Lipshitz, Wannamaker and Vanderkooy, "Quantization
//! and dither: a theoretical survey", JAES 1992), optional noise shaping, an
//! automatic mute on digital silence and a 1 Hz filter against DC offset.
//!
//! The `ear` shape is a nine-tap error feedback filter of our own, found by
//! linear prediction on the inverse of the hearing threshold (Terhardt, "Calculating
//! virtual pitch", 1979), the method of Wannamaker, "Psychoacoustically optimal
//! noise shaping" (JAES 1992), with the threshold's range limited to 30 dB.
//!
//! The noise depends on the song position and a fixed seed, and the shaping
//! memory starts afresh every tenth of a second of the song, so Live, the export
//! and a jump give the same samples.

use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool};

const BITS: usize = 0;
const SHAPE: usize = 1;
const AMOUNT: usize = 2;
const AUTO_BLACK: usize = 3;
const DC: usize = 4;

const CONTROLS: &[Control] = &[
    Control::choice("bits", "Bits", &["off", "16", "20", "24"], 1, "The bit depth of the file; off leaves the values alone.").fixed(),
    Control::choice("shape", "Noise shape", &["flat", "high", "ear"], 0, "Flat spreads the noise evenly; high and ear move it to where hearing is weaker.").fixed(),
    Control::linear("amount", "Dither", "", 0.0, 1.0, 1.0, 0.01, "Size of the noise; 1 is one step each way, which removes distortion.").fixed(),
    Control::switch("auto_black", "Mute on silence", true, "Writes exact silence after a tenth of a second of silence.").fixed(),
    Control::switch("dc_filter", "DC filter", true, "Removes a constant offset below 1 Hz.").fixed(),
];

/// Feedback weights of the earlier errors.
const HIGH: [f64; 1] = [1.0];
const EAR: [f64; 9] = [1.69727, -1.08272, -0.16375, 0.48074, -0.04687, -0.31123, 0.05118, 0.14413, -0.12413];
/// Samples after which the shaping memory starts afresh.
const BLOCK: i64 = 4800;
/// Silence this long mutes the output.
const SILENT: u32 = 4800;
/// The pole of the DC filter, 1 Hz at 48 kHz.
const DC_POLE: f64 = 1.0 - 2.0 * core::f64::consts::PI / 48000.0;

struct Dither {
    /// Steps per full scale; 0 for off.
    scale: f64,
    shape: usize,
    amount: f64,
    auto_black: bool,
    dc: bool,
    errors: [[f64; 9]; 2],
    last_in: [f64; 2],
    last_out: [f64; 2],
    quiet: u32,
    used: u32,
    counted: i64,
}

/// Two repeatable uniform values in -0.5..0.5 for one side at one song sample.
#[inline]
fn pair(frame: i64, side: usize) -> (f64, f64) {
    let mut z = (frame as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (side as u64 + 17).wrapping_mul(0xD1B5_4A32_D192_ED03);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    let unit = |v: u32| v as f64 / 4294967296.0 - 0.5;
    (unit(z as u32), unit((z >> 32) as u32))
}

/// The number of bits a sample needs, up to 24.
#[inline]
fn depth(x: f32) -> u32 {
    let v = (x as f64 * 8_388_608.0 + 0.5).floor() as i64;
    if v == 0 { 0 } else { 24 - v.trailing_zeros().min(23) }
}

impl Tool for Dither {
    fn reset(&mut self) {
        #[cfg(test)]
        if crate::tools::reverb::space::planted::planted(crate::tools::reverb::space::planted::Fault::Leftover) {
            return;
        }
        self.errors = [[0.0; 9]; 2];
        self.last_in = [0.0; 2];
        self.last_out = [0.0; 2];
        self.quiet = SILENT;
        self.used = 0;
        self.counted = 0;
    }
    fn update(&mut self, p: &Params) {
        self.scale = match p.get(BITS) as usize {
            0 => 0.0,
            1 => 32768.0,
            2 => 524_288.0,
            _ => 8_388_608.0,
        };
        self.shape = p.get(SHAPE) as usize;
        self.amount = p.get(AMOUNT);
        self.auto_black = p.get(AUTO_BLACK) >= 0.5;
        self.dc = p.get(DC) >= 0.5;
    }
    fn process(&mut self, io: &mut Io) {
        for i in 0..io.len() {
            let frame = io.frame + i as i64;
            if frame.rem_euclid(BLOCK) == 0 {
                self.errors = [[0.0; 9]; 2];
            }
            // The bit meter: what the input uses, over the last second.
            let needs = depth(io.left[i]).max(depth(io.right[i]));
            self.counted += 1;
            if needs >= self.used || self.counted > 48000 {
                self.used = needs;
                self.counted = 0;
            }
            self.quiet = if io.left[i] == 0.0 && io.right[i] == 0.0 { self.quiet.saturating_add(1) } else { 0 };
            for c in 0..2 {
                let out = if c == 0 { &mut io.left[i] } else { &mut io.right[i] };
                let mut x = *out as f64;
                if self.dc {
                    let y = crate::math::flush(x - self.last_in[c] + DC_POLE * self.last_out[c]);
                    self.last_in[c] = x;
                    self.last_out[c] = y;
                    x = y;
                }
                if self.auto_black && self.quiet >= SILENT {
                    self.errors[c] = [0.0; 9];
                    *out = 0.0;
                    continue;
                }
                if self.scale == 0.0 {
                    *out = x as f32;
                    continue;
                }
                let taps: &[f64] = match self.shape {
                    1 => &HIGH,
                    2 => &EAR,
                    _ => &[],
                };
                let e = &mut self.errors[c];
                let mut v = x * self.scale;
                for (h, past) in taps.iter().zip(e.iter()) {
                    v -= h * past;
                }
                let (a, b) = pair(frame, c);
                let q = (v + self.amount * (a + b) + 0.5).floor().clamp(-self.scale, self.scale - 1.0);
                e.rotate_right(1);
                // A clipped step must not grow the memory.
                e[0] = (q - v).clamp(-2.0, 2.0);
                *out = (q / self.scale) as f32;
            }
        }
        io.meters[0] = self.used as f32;
        #[cfg(test)]
        crate::tools::reverb::space::planted::spoil(io);
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let mut t = Dither { scale: 0.0, shape: 0, amount: 1.0, auto_black: true, dc: true, errors: [[0.0; 9]; 2], last_in: [0.0; 2], last_out: [0.0; 2], quiet: SILENT, used: 0, counted: 0 };
    t.update(params);
    t.reset();
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:dither",
    version: 1,
    label: "Dither",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["bits_used"],
    auto: Auto::NONE,
    make,
}];
