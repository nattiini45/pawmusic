//! The modelled strings. Each string is a set of decaying partials in two directions of vibration that
//! lives as long as it sounds. A stroke rests on what is moving, takes away what the contact stops and
//! lets go with a new shape, which adds to what is left. A new fret changes the frequencies and keeps
//! the energy, so bends, hammer-ons and slides are the same string going on.

use super::plan::{Kind, Stroke};
use super::{release_db, Dice, Settings, FED, FEED_STEP, RATE, STRINGS};
use crate::math::{cos, exp, pow, sin, tan, PI};

const MODES: usize = 160;
const WAYS: usize = 2;
const UPDATE: u32 = 32;
const TOP_HZ: f64 = 11_000.0;
const PIF: f32 = core::f32::consts::PI;

struct Shape {
    beta: f64,
    pickup: f64,
    level: f64,
    corner: f64,
    theta: f64,
}

struct Wire {
    re: [[f32; MODES]; WAYS],
    im: [[f32; MODES]; WAYS],
    cr: [[f32; MODES]; WAYS],
    ci: [[f32; MODES]; WAYS],
    keep: [f32; MODES],
    add_re: [[f32; MODES]; WAYS],
    add_im: [[f32; MODES]; WAYS],
    modes: usize,
    open: i32,
    touch_left: usize,
    touch_len: usize,
    ramp: usize,
    hz: f64,
    target: f64,
    glide: f64,
    slide_from: f64,
    slide_steps: f64,
    slide_left: u32,
    slide_len: u32,
    bend: f64,
    chan: u8,
    released: f64,
    release_to: f64,
    blip: f64,
    noise: f32,
    fret: i32,
    /// Energy the last pick left on the string, once the pick had gone.
    struck: f32,
    active: bool,
    dirty: bool,
}

impl Wire {
    fn new(open: i32) -> Box<Wire> {
        Box::new(Wire {
            re: [[0.0; MODES]; WAYS],
            im: [[0.0; MODES]; WAYS],
            cr: [[0.0; MODES]; WAYS],
            ci: [[0.0; MODES]; WAYS],
            keep: [1.0; MODES],
            add_re: [[0.0; MODES]; WAYS],
            add_im: [[0.0; MODES]; WAYS],
            modes: 0,
            open,
            touch_left: 0,
            touch_len: 1,
            ramp: 1,
            hz: 110.0,
            target: 110.0,
            glide: 0.0,
            slide_from: 110.0,
            slide_steps: 0.0,
            slide_left: 0,
            slide_len: 1,
            bend: 0.0,
            chan: 0,
            released: 0.0,
            release_to: 0.0,
            blip: 0.0,
            noise: 0.0,
            fret: 0,
            struck: 0.0,
            active: false,
            dirty: false,
        })
    }

    fn energy(&self) -> f32 {
        (0..WAYS).map(|way| (0..self.modes).map(|m| self.re[way][m] * self.re[way][m] + self.im[way][m] * self.im[way][m]).sum::<f32>()).sum()
    }

    /// How stiff the string is: it raises the upper partials.
    fn stiffness(&self) -> f64 {
        match self.open {
            ..=37 => 8e-5,
            38..=42 => 1.3e-4,
            43..=47 => 9e-5,
            48..=52 => 6e-5,
            53..=56 => 1.1e-4,
            57..=61 => 4e-5,
            _ => 3e-5,
        }
    }

    /// Decay of the lowest partials in dB per second: heavy strings ring longer than light ones.
    fn decay(&self) -> f64 {
        let open = f64::from(self.open);
        if open >= 40.0 {
            let up = (open - 40.0) / 24.0;
            2.2 + 3.0 * up * up
        } else {
            (2.2 - (40.0 - open) * 0.06).max(1.2)
        }
    }

    fn silence(&mut self) {
        self.re = [[0.0; MODES]; WAYS];
        self.im = [[0.0; MODES]; WAYS];
        self.modes = 0;
        self.touch_left = 0;
        self.active = false;
    }
}

pub struct Modelled {
    strings: Vec<Box<Wire>>,
    fingers: bool,
    pick_position: f64,
    pickup_position: f64,
    hardness: f64,
    touch: f64,
    ring: f64,
    sustain: f64,
    noise_amount: f64,
    sympathy: f32,
    variation: f32,
    tick: u32,
    muted: f32,
    noise: Dice,
    g: f32,
    k: f32,
    low: [f32; 2],
    soft: f32,
    soft_k: f32,
    high: f32,
    high_k: f32,
    hiss: [f32; 2],
}

fn hz(pitch: f64) -> f64 {
    440.0 * pow(2.0, (pitch - 69.0) / 12.0)
}

impl Modelled {
    pub fn new(set: &Settings) -> Modelled {
        let bass = set.tuning.iter().any(|&p| p < 36);
        Modelled {
            strings: (0..STRINGS).map(|i| Wire::new(set.tuning.get(i).copied().unwrap_or(40))).collect(),
            fingers: set.get("style") >= 0.5,
            pick_position: set.get("pick_position"),
            pickup_position: set.get("pickup_position"),
            hardness: set.get("hardness"),
            touch: set.get("touch"),
            ring: set.get("ring"),
            sustain: set.get("sustain"),
            noise_amount: set.get("noise"),
            sympathy: set.get("sympathy") as f32,
            variation: set.get("variation") as f32,
            tick: 0,
            muted: 0.0,
            noise: Dice::new(0x2545_F491),
            g: tan(PI * set.get("tone_hz") / RATE) as f32,
            k: (1.0 / 2.2) as f32,
            low: [0.0; 2],
            soft: 0.0,
            soft_k: (1.0 - exp(-2.0 * PI * 7500.0 / RATE)) as f32,
            high: 0.0,
            high_k: (2.0 * PI * if bass { 24.0 } else { 45.0 } / RATE) as f32,
            hiss: [0.0; 2],
        }
    }

    fn tune(&mut self, i: usize, palm: f32) {
        let (sustain, ring) = (self.sustain, self.ring);
        let s = &mut self.strings[i];
        let base = s.hz * pow(2.0, (s.bend + s.blip * 0.01) / 12.0);
        let (stiff, low) = (s.stiffness(), s.decay());
        let mute = f64::from(palm) * f64::from(palm);
        let release = s.released * release_db(ring, s.fret);
        let top = TOP_HZ.min(0.44 * RATE);
        let mut count = 0;
        for m in 0..MODES {
            let k = (m + 1) as f64;
            let f = k * base * (1.0 + stiff * k * k).sqrt();
            if f > top {
                break;
            }
            count = m + 1;
            let khz = f * 0.001;
            let db = (low + 2.1 * khz + 0.5 * khz * khz) / sustain + mute * (45.0 + 170.0 * khz) + release * (1.0 + 0.3 * khz);
            for way in 0..WAYS {
                let (spread, weight) = if way == 0 { (0.0, 1.25) } else { (0.00045, 0.72) };
                let w = 2.0 * PI * (f * (1.0 + spread) + 0.11 * way as f64) / RATE;
                let r = exp(-db * weight / 8.6859 / RATE);
                s.cr[way][m] = (r * cos(w)) as f32;
                s.ci[way][m] = (r * sin(w)) as f32;
            }
        }
        for way in 0..WAYS {
            for m in count..s.modes {
                s.re[way][m] = 0.0;
                s.im[way][m] = 0.0;
            }
        }
        s.modes = count;
        s.dirty = false;
    }

    /// The shape a stroke leaves behind: `beta` is where it lets go and `pickup` where it is heard, both as
    /// shares of the sounding length. Returns it as additions that build up over `ramp` samples.
    fn shape(s: &mut Wire, shape: Shape, scatter: f32, dice: &mut Dice) {
        let Shape { beta, pickup, level, corner, theta } = shape;
        let (sb, cb) = (sin(PI * beta) as f32, cos(PI * beta) as f32);
        let (sp, cp) = (sin(PI * pickup) as f32, cos(PI * pickup) as f32);
        let (mut a, mut ac, mut b, mut bc) = (0.0f32, 1.0f32, 0.0f32, 1.0f32);
        let turns = [cos(theta) as f32, sin(theta) as f32];
        for m in 0..MODES {
            (a, ac) = (a * cb + ac * sb, ac * cb - a * sb);
            (b, bc) = (b * cp + bc * sp, bc * cp - b * sp);
            let k = (m + 1) as f64;
            let over = k * s.target / corner;
            let amount = (level / pow(k, 0.55) / (1.0 + over * over)) as f32 * a * b * (1.0 + 0.12 * scatter * dice.next());
            for way in 0..WAYS {
                let phi = 1.1 * scatter * dice.next() * (k as f32 / 6.0).min(1.0);
                let part = amount * turns[way];
                s.add_re[way][m] = part * cos(f64::from(phi)) as f32;
                s.add_im[way][m] = part * sin(f64::from(phi)) as f32;
            }
        }
    }

    pub fn stroke(&mut self, k: &Stroke, wheel: &[f32; 16]) {
        let mut dice = Dice::new(k.seed);
        let var = self.variation;
        let v = k.vel / 127.0;
        let (fingers, hardness, touch, noise) = (self.fingers, self.hardness, self.touch, self.noise_amount);
        let (pick_position, pickup_position) = (self.pick_position, self.pickup_position);
        let s = &mut self.strings[k.string];
        let note = hz(f64::from(k.pitch));
        let stretch = pow(2.0, f64::from(k.fret) / 12.0);
        let pickup = (pickup_position * stretch).clamp(0.02, 0.48);
        let jitter = f64::from(var * dice.next());
        let level = (0.25 + 0.75 * v * v) * exp(0.069 * jitter) * 0.32;
        let was = s.active;
        s.chan = k.chan;
        s.bend = f64::from(wheel[k.chan as usize]);
        s.released = 0.0;
        s.release_to = 0.0;
        s.target = note;
        s.fret = k.fret;
        if was && k.kind != Kind::Pick {
            if k.kind == Kind::Slide {
                let steps = 12.0 * crate::math::log2_fast(note / s.hz);
                s.slide_from = s.hz;
                s.slide_steps = steps;
                s.slide_len = ((0.05 + 0.014 * steps.abs()) * RATE) as u32;
                s.slide_left = s.slide_len;
                return;
            }
            s.slide_left = 0;
            s.glide = 0.004;
            Modelled::shape(s, Shape { beta: 0.3, pickup, level: level * 0.12, corner: 2500.0, theta: 0.55 }, var, &mut dice);
            let now = s.energy();
            let feed = if now > 0.0 { (FED * FED * s.struck / now).sqrt().clamp(1.0, FEED_STEP) } else { 1.0 };
            s.keep = [pow(f64::from(feed), 1.0 / 96.0) as f32; MODES];
            s.ramp = 96;
            s.touch_left = s.ramp;
            s.touch_len = s.ramp;
            s.noise = 0.0;
            s.dirty = true;
            return;
        }
        s.hz = note;
        s.slide_left = 0;
        s.glide = 0.0;
        s.struck = 0.0;
        s.active = true;
        let soft = if fingers { 0.45 } else { 1.0 };
        let beta = ((pick_position + 0.025 * f64::from(var * dice.next()) + if k.down { 0.008 } else { -0.008 } * f64::from(var)) * stretch).clamp(0.03, 0.48);
        let contact = (0.0031 - 0.0018 * v) * (1.0 + 0.3 * f64::from(var * dice.next())) * if fingers { 2.2 } else { 1.0 };
        let kappa = (touch * if fingers { 0.85 } else { 1.0 } * (1.0 + 0.18 * f64::from(var * dice.next()))).clamp(0.0, 0.97);
        let corner = (900.0 + 7500.0 * hardness * (0.35 + 0.65 * v * v)) * 4.5 * soft * (1.0 + 0.14 * f64::from(var * dice.next()));
        let lean = if fingers { 0.0 } else if k.down { 0.12 } else { -0.12 };
        let theta = 0.55 + lean * f64::from(var) + 0.2 * f64::from(var * dice.next());
        s.ramp = (((0.00012 + 0.00022 * (1.0 - v) + 0.00012 * f64::from(var * dice.next())) * RATE) as usize).max(4);
        let samples = ((contact * RATE) as usize).max(s.ramp + 1);
        let (sb, cb) = (sin(PI * beta) as f32, cos(PI * beta) as f32);
        let (mut a, mut ac) = (0.0f32, 1.0f32);
        for m in 0..MODES {
            (a, ac) = (a * cb + ac * sb, ac * cb - a * sb);
            let stopped = (1.0 - kappa as f32 * (0.72 + 0.28 * a * a)).max(0.02);
            let f = (m + 1) as f64 * note;
            s.keep[m] = pow(f64::from(stopped), (1.0 + f / 2500.0) / samples as f64) as f32;
        }
        Modelled::shape(s, Shape { beta, pickup, level, corner, theta }, var, &mut dice);
        s.touch_left = samples;
        s.touch_len = samples;
        s.noise = (noise * 0.06 * level * (0.4 + 0.6 * hardness) * if fingers { 0.35 } else { 1.0 } * (1.0 + 0.6 * f64::from(var * dice.next()))) as f32;
        s.blip = 11.0 * v * v * v * (1.0 + 0.5 * f64::from(var * dice.next()));
        s.dirty = true;
    }

    pub fn release(&mut self, string: usize) {
        self.strings[string].release_to = 1.0;
    }

    fn update(&mut self, palm: f32, wheel: &[f32; 16]) {
        let mute_moved = (palm - self.muted).abs() > 1e-3;
        if mute_moved {
            self.muted = palm;
        }
        for i in 0..STRINGS {
            let s = &mut self.strings[i];
            if !s.active {
                continue;
            }
            let want = f64::from(wheel[s.chan as usize]);
            if (want - s.bend).abs() > 1e-4 {
                s.bend += (want - s.bend) * 0.5;
                s.dirty = true;
            }
            if (s.release_to - s.released).abs() > 1e-4 {
                s.released += (s.release_to - s.released) * 0.12;
                s.dirty = true;
            }
            if s.slide_left > 0 {
                s.slide_left = s.slide_left.saturating_sub(UPDATE);
                let done = 1.0 - f64::from(s.slide_left) / f64::from(s.slide_len);
                let along = done * s.slide_steps.abs();
                let fret = along.floor() + ((along.fract() - 0.6).max(0.0) / 0.4);
                s.hz = if s.slide_left == 0 { s.target } else { s.slide_from * pow(2.0, fret * s.slide_steps.signum() / 12.0) };
                s.dirty = true;
            } else if (s.target - s.hz).abs() > 0.01 {
                s.hz += (s.target - s.hz) * if s.glide > 0.0 { (f64::from(UPDATE) / (s.glide * RATE)).min(1.0) } else { 1.0 };
                s.dirty = true;
            }
            if s.blip > 0.0 {
                s.blip = if s.blip > 0.05 { s.blip * 0.9853 } else { 0.0 };
                s.dirty = true;
            }
            self.settle(i, mute_moved);
        }
    }

    /// Retunes a string that moved and clears what has died away.
    fn settle(&mut self, i: usize, mute_moved: bool) {
        if self.strings[i].dirty || mute_moved {
            self.tune(i, self.muted);
        }
        let s = &mut self.strings[i];
        if s.touch_left == 0 {
            let mut energy = 0.0f32;
            for way in 0..WAYS {
                for m in 0..s.modes {
                    let e = s.re[way][m] * s.re[way][m] + s.im[way][m] * s.im[way][m];
                    if e < 1e-24 {
                        s.re[way][m] = 0.0;
                        s.im[way][m] = 0.0;
                    }
                    energy += e;
                }
            }
            if s.struck == 0.0 {
                s.struck = energy;
            }
            if energy < 1e-11 {
                s.silence();
            }
        }
    }

    /// One mono sample.
    pub fn run(&mut self, palm: f32, wheel: &[f32; 16]) -> f32 {
        if self.tick % UPDATE == 0 {
            self.update(palm, wheel);
        }
        self.tick = self.tick.wrapping_add(1);
        let mut each = [0.0f32; STRINGS];
        let (mut total, mut hiss) = (0.0f32, 0.0f32);
        for (i, s) in self.strings.iter_mut().enumerate() {
            if !s.active {
                continue;
            }
            let n = s.modes;
            if s.touch_left > 0 {
                for way in 0..WAYS {
                    for m in 0..n {
                        s.re[way][m] *= s.keep[m];
                        s.im[way][m] *= s.keep[m];
                    }
                }
                let u = 1.0 - s.touch_left as f32 / s.touch_len as f32;
                if s.noise > 0.0 {
                    hiss += s.noise * crate::math::sin(f64::from(PIF * u)) as f32 * self.noise.next();
                }
                s.touch_left -= 1;
                if s.touch_left < s.ramp {
                    let part = 1.0 / s.ramp as f32;
                    for way in 0..WAYS {
                        for m in 0..n {
                            s.re[way][m] += s.add_re[way][m] * part;
                            s.im[way][m] += s.add_im[way][m] * part;
                        }
                    }
                }
            }
            let mut y = 0.0f32;
            for way in 0..WAYS {
                let (re, im, cr, ci) = (&mut s.re[way][..n], &mut s.im[way][..n], &s.cr[way][..n], &s.ci[way][..n]);
                let mut sum = 0.0f32;
                for m in 0..n {
                    let a = cr[m] * re[m] - ci[m] * im[m];
                    let b = ci[m] * re[m] + cr[m] * im[m];
                    re[m] = a;
                    im[m] = b;
                    sum += b;
                }
                y += if way == 0 { sum } else { sum * 0.55 };
            }
            each[i] = y;
            total += y;
        }
        if self.sympathy > 0.0 {
            let push = self.sympathy * (0.032 / RATE as f32);
            for (i, s) in self.strings.iter_mut().enumerate() {
                if !s.active {
                    continue;
                }
                let drive = (total - each[i]) * push;
                for m in 0..s.modes.min(24) {
                    s.re[0][m] += drive;
                }
            }
        }
        self.hiss[0] += 0.55 * (hiss - self.hiss[0]);
        self.hiss[1] += 0.2 * (self.hiss[0] - self.hiss[1]);
        let x = total + (self.hiss[0] - self.hiss[1]) * 3.0;
        let v1 = (self.low[0] + self.g * (x - self.low[1])) / (1.0 + self.g * (self.g + self.k));
        let v2 = self.low[1] + self.g * v1;
        self.low = [crate::math::flush32(2.0 * v1 - self.low[0]), crate::math::flush32(2.0 * v2 - self.low[1])];
        self.soft = crate::math::flush32(self.soft + self.soft_k * (v2 - self.soft));
        self.high = crate::math::flush32(self.high + self.high_k * (self.soft - self.high));
        (self.soft - self.high) * 1.6
    }
}
