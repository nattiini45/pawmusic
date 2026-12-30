//! `paw:media`: the sound of a radio, a cassette, a record or a telephone
//! speaker, from filters, drift, noise and curves.
//!
//! One Wear control scales everything, and each part has its own share of it.
//! Speed wobble is a moving delay (J. Dattorro, "Effect design, part 2", JAES
//! 1997), read with the windowed-sinc fraction of `space.rs`; the overload is a
//! soft curve run four times oversampled (`over.rs`). Every random part comes
//! from the seed and the song position, so it repeats exactly.

use super::chorus::motion::{self, along, cell, drift, hush, sine, soft, warp, Switch};
use super::drive::over::{self, Downsampler, Lane, Upsampler, F2};
use super::reverb::space::{sinc_table, Line};
use crate::math::{db_fast, exp2_fast, flush, gain_fast, log2_fast};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE};

const KIND: usize = 0;
const WEAR: usize = 1;
const BAND: usize = 2;
const NOISE: usize = 3;
const WOBBLE: usize = 4;
const DROPOUTS: usize = 5;
const CRUSH: usize = 6;
const PRESS: usize = 7;
const SEED: usize = 8;

const KINDS: &[&str] = &["radio", "cassette", "record", "telephone"];

const CONTROLS: &[Control] = &[
    Control::choice("kind", "Medium", KINDS, 1, "Which machine or speaker the sound has been through."),
    Control::linear("wear_pct", "Wear", "%", 0.0, 100.0, 50.0, 1.0, "How worn it is; moves everything below together. 0 changes nothing."),
    Control::linear("band_pct", "Bandwidth loss", "%", 0.0, 200.0, 100.0, 1.0, "How much of the lows and highs goes missing."),
    Control::linear("noise_pct", "Noise", "%", 0.0, 200.0, 100.0, 1.0, "Hiss, crackle and rumble of the medium."),
    Control::linear("wobble_pct", "Wobble", "%", 0.0, 200.0, 100.0, 1.0, "Slow and fast changes of speed, heard as pitch."),
    Control::linear("dropouts_pct", "Dropouts", "%", 0.0, 200.0, 100.0, 1.0, "Short dips and fades in the level."),
    Control::linear("crush_pct", "Overload", "%", 0.0, 200.0, 100.0, 1.0, "Soft distortion of a small speaker or a hot tape."),
    Control::linear("compress_pct", "Compression", "%", 0.0, 200.0, 100.0, 1.0, "How much loud and quiet are pressed together."),
    Control::linear("seed", "Seed", "", 1.0, 999.0, 1.0, 1.0, "Another seed gives other noise, dips and wobble.").fixed(),
];

/// What a medium does at full wear.
struct Medium {
    low_hz: f64,
    high_hz: f64,
    /// A resonance of the speaker or the head.
    peak: (f64, f64),
    hiss_db: f64,
    rumble_db: f64,
    /// Clicks a second and their level.
    crackle: (f64, f64),
    /// Delay swing in ms and speed in Hz.
    wow: (f64, f64),
    flutter: (f64, f64),
    /// Dips a second, their shortest and longest length in samples.
    drops: (f64, f64, f64),
    crush: f64,
    press: f64,
}

const MEDIA: [Medium; 4] = [
    Medium { low_hz: 220.0, high_hz: 4500.0, peak: (1800.0, 5.0), hiss_db: -44.0, rumble_db: -120.0, crackle: (6.0, -26.0), wow: (0.2, 0.3), flutter: (0.0, 6.0), drops: (0.5, 6000.0, 22_000.0), crush: 0.5, press: 1.0 },
    Medium { low_hz: 70.0, high_hz: 9000.0, peak: (100.0, 2.5), hiss_db: -46.0, rumble_db: -120.0, crackle: (0.0, -120.0), wow: (1.3, 0.8), flutter: (0.045, 9.0), drops: (0.6, 960.0, 4800.0), crush: 0.4, press: 0.5 },
    Medium { low_hz: 45.0, high_hz: 11_000.0, peak: (250.0, 1.5), hiss_db: -56.0, rumble_db: -44.0, crackle: (14.0, -20.0), wow: (1.5, 0.5556), flutter: (0.012, 11.0), drops: (0.0, 960.0, 960.0), crush: 0.25, press: 0.25 },
    Medium { low_hz: 380.0, high_hz: 3200.0, peak: (1150.0, 6.0), hiss_db: -52.0, rumble_db: -120.0, crackle: (0.0, -120.0), wow: (0.0, 1.0), flutter: (0.0, 6.0), drops: (0.15, 960.0, 4800.0), crush: 1.0, press: 0.8 },
];

/// The delay the speed wobble swings round.
const CENTRE: usize = 240;
const OVER: usize = 4;
/// One dip at most in each stretch of this many samples, one click in the other.
const DROP_CELL: i64 = 24_000;
const CLICK_CELL: i64 = 1200;
/// Noise stays this long after the sound stops, then fades out.
const HOLD: u32 = 48_000;
const FADE: u32 = 24_000;
/// The pressing threshold, and the level it leaves alone.
const THRESHOLD_DB: f64 = -30.0;

/// The state variable filter of `motion.rs` for both channels at once.
#[derive(Clone, Copy)]
struct Pair {
    hz: f64,
    k: f64,
    a: [F2; 3],
    s: [F2; 2],
}

impl Pair {
    fn new() -> Pair {
        Pair { hz: 0.0, k: 0.0, a: [F2::splat(0.0); 3], s: [F2::splat(0.0); 2] }
    }
    #[inline(always)]
    fn tune(&mut self, hz: f64, k: f64) {
        if hz == self.hz && k == self.k {
            return;
        }
        let g = warp(hz, RATE);
        (self.hz, self.k) = (hz, k);
        let a1 = 1.0 / (1.0 + g * (g + k));
        self.a = [a1, g * a1, g * g * a1].map(F2::splat);
    }
    fn clear(&mut self) {
        self.s = [F2::splat(0.0); 2];
    }
    /// Low pass, band pass and high pass of `x`.
    #[inline(always)]
    fn tick(&mut self, x: F2) -> (F2, F2, F2) {
        let v3 = x - self.s[1];
        let v1 = self.a[0] * self.s[0] + self.a[1] * v3;
        let v2 = self.s[1] + self.a[1] * self.s[0] + self.a[2] * v3;
        self.s = [(v1 + v1 - self.s[0]).flush(), (v2 + v2 - self.s[1]).flush()];
        (v2, v1, x - F2::splat(self.k) * v1 - v2)
    }
}

/// What a medium's filters and curve work with, from the amounts at the end of
/// a piece.
#[derive(Clone, Copy, Default)]
struct Set {
    lows: f64,
    highs: f64,
    share: f64,
    bump: f64,
    crush: f64,
    drive: f64,
    level: f64,
    hiss: f64,
    rumble: f64,
    click: f64,
}

fn set(m: &Medium, a: &Amounts) -> Set {
    let span = |from: f64, to: f64| exp2_fast(log2_fast(from) + a.band * (log2_fast(to) - log2_fast(from)));
    let drive = 1.0 + 3.0 * (m.crush * a.crush).min(2.0);
    Set {
        lows: span(20.0, m.low_hz).min(1500.0),
        highs: span(20_000.0, m.high_hz).max(1200.0),
        share: (a.band * 8.0).min(1.0),
        bump: (gain_fast(m.peak.1 * a.band.min(1.5)) - 1.0) * 0.8,
        // At none it is the delayed sound itself.
        crush: (m.crush * a.crush * 4.0).min(1.0),
        drive,
        level: 0.25 / soft(0.25 * drive),
        hiss: gain_fast(m.hiss_db),
        rumble: 8.0 * gain_fast(m.rumble_db),
        click: 2.0 * gain_fast(m.crackle.1),
    }
}

/// The share of each part, 0 to 2: wear times its own control.
#[derive(Clone, Copy, Default)]
struct Amounts {
    band: f64,
    noise: f64,
    wobble: f64,
    drops: f64,
    crush: f64,
    press: f64,
}

fn amounts(wear: f64, share: [f64; 6]) -> Amounts {
    let [band, noise, wobble, drops, crush, press] = share.map(|s| wear * 0.01 * s * 0.01);
    Amounts { band, noise, wobble, drops, crush, press }
}

struct Media {
    latency: usize,
    up: Upsampler<F2>,
    down: Downsampler<F2>,
    clean: [Line; 2],
    lines: [Line; 2],
    table: Vec<f32>,
    high: [Pair; 2],
    low: [Pair; 2],
    peak: Pair,
    rumble: [f64; 2],
    /// The two cut frequencies as they glide, 0 until first heard.
    cuts: [f64; 2],
    glide: f64,
    level: f64,
    attack: f64,
    release: f64,
    quiet: u32,
    switch: Switch,
}

/// Where the speed has taken the tape at song position `at`, in samples.
fn swing(m: &Medium, seed: u64, at: i64) -> f64 {
    let t = at as f64 / RATE;
    let slow = 0.7 * sine(t * m.wow.1) + 0.3 * drift(seed + 11, t * m.wow.1 * 1.7);
    let fast = 0.6 * sine(t * m.flutter.1) + 0.4 * drift(seed + 12, t * m.flutter.1 * 2.3);
    (m.wow.0 * slow + m.flutter.0 * fast) * 1e-3 * RATE
}

/// The level of the dips at song position `at`.
fn dip(m: &Medium, seed: u64, amount: f64, at: i64) -> f64 {
    let n = at.div_euclid(DROP_CELL);
    if amount <= 0.0 || motion::unit(seed + 21, n) >= m.drops.0 * amount * DROP_CELL as f64 / RATE {
        return 1.0;
    }
    let length = m.drops.1 + motion::unit(seed + 22, n) * (m.drops.2 - m.drops.1);
    let start = (n * DROP_CELL) as f64 + motion::unit(seed + 23, n) * (DROP_CELL as f64 - length);
    let u = (at as f64 - start) / length;
    if !(0.0..1.0).contains(&u) {
        return 1.0;
    }
    let depth = 1.0 - gain_fast(-(6.0 + 18.0 * motion::unit(seed + 24, n)) * amount.min(1.0));
    let bell = sine(u * 0.5);
    1.0 - depth * bell * bell
}

/// The click at song position `at`, at full level 1.
fn click(m: &Medium, seed: u64, amount: f64, at: i64) -> f64 {
    let n = at.div_euclid(CLICK_CELL);
    if motion::unit(seed + 31, n) >= m.crackle.0 * amount.min(1.5) * CLICK_CELL as f64 / RATE {
        return 0.0;
    }
    let length = 6 + (motion::unit(seed + 32, n) * 60.0) as i64;
    let d = at - n * CLICK_CELL - (motion::unit(seed + 33, n) * (CLICK_CELL - length) as f64) as i64;
    if !(0..length).contains(&d) {
        return 0.0;
    }
    let fall = 1.0 - d as f64 / length as f64;
    let size = motion::unit(seed + 34, n);
    size * size * fall * fall * fall * motion::noise(seed + 35, at)
}

impl Tool for Media {
    fn latency(&self) -> usize {
        self.latency
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover) {
            return;
        }
        self.up = Upsampler::new(OVER);
        self.down = Downsampler::new(OVER);
        self.clean.iter_mut().chain(self.lines.iter_mut()).for_each(Line::reset);
        self.high.iter_mut().chain(self.low.iter_mut()).for_each(Pair::clear);
        self.peak.clear();
        self.rumble = [0.0; 2];
        self.cuts = [0.0; 2];
        self.level = 0.0;
        self.quiet = HOLD + FADE;
        self.switch.reset();
    }
    fn settled(&self) -> bool {
        self.quiet > HOLD + FADE + 9600
    }
    fn process(&mut self, io: &mut Io) {
        let p = io.params;
        let wanted = (p.get(KIND) as usize).min(KINDS.len() - 1);
        let seed = p.get(SEED) as u64;
        let (start, into) = cell(io.frame);
        let both = |m: &Medium| [swing(m, seed, start), swing(m, seed, start + CHUNK as i64)];
        let last = amounts(p.get(WEAR), [BAND, NOISE, WOBBLE, DROPOUTS, CRUSH, PRESS].map(|c| p.get(c)));
        let mut ends = [[0.0; 2]; 2];
        let mut sets = [Set::default(); 2];
        let mut known = [usize::MAX; 2];
        let mut moved_ms = 0.0;
        for i in 0..io.len() {
            let at = io.frame + i as i64;
            let a = amounts(io.ramp(WEAR, i), [BAND, NOISE, WOBBLE, DROPOUTS, CRUSH, PRESS].map(|c| io.ramp(c, i)));
            let x = [io.left[i] as f64, io.right[i] as f64];
            self.quiet = if x == [0.0; 2] { self.quiet.saturating_add(1) } else { 0 };
            // Another medium comes in from silence, so the change never clicks.
            let (kind, faded, _) = self.switch.tick(wanted);
            let m = &MEDIA[kind];
            let slot = usize::from(kind == wanted);
            if known[slot] != kind {
                (known[slot], ends[slot], sets[slot]) = (kind, both(m), set(m, &last));
            }
            let now = &sets[slot];
            let present = ((HOLD + FADE).saturating_sub(self.quiet) as f64 / FADE as f64).min(1.0);

            // Pressing: up below the middle, down above it, both sides alike.
            let peak = x[0].abs().max(x[1].abs());
            let coef = if peak > self.level { self.attack } else { self.release };
            self.level = flush(self.level + coef * (peak - self.level));
            let press = (m.press * a.press).min(1.0);
            let gain = if press > 0.0 {
                let above = (db_fast(self.level.max(1e-6)) - THRESHOLD_DB).max(0.0);
                gain_fast(press * (9.0 - 0.75 * above))
            } else {
                1.0
            };
            let x = [x[0] * gain, x[1] * gain];

            // Overload, four times over.
            let mut over = [F2::splat(0.0); over::MAX];
            self.up.tick(F2::new(x[0], x[1]), &mut over);
            for v in over.iter_mut().take(OVER) {
                *v = F2::new(soft(v.a() * now.drive) * now.level, soft(v.b() * now.drive) * now.level);
            }
            let hot = self.down.tick(&mut over);
            let hot = [hot.a(), hot.b()];

            for (cut, target) in self.cuts.iter_mut().zip([now.lows, now.highs]) {
                if *cut == 0.0 || (*cut - target).abs() < 0.01 {
                    *cut = target;
                } else {
                    *cut += self.glide * (target - *cut);
                }
            }
            let noise = present * a.noise;
            let click = if noise > 0.0 && m.crackle.0 > 0.0 { click(m, seed, a.noise, at) * now.click } else { 0.0 };
            let mut v = [0.0; 2];
            for (c, v) in v.iter_mut().enumerate() {
                self.clean[c].push(x[c]);
                let clean = self.clean[c].get(self.latency - CENTRE);
                *v = clean + now.crush * (hot[c] - clean);
                // The medium's noise; the rumble is only followed where there is one.
                if noise > 0.0 {
                    if m.rumble_db > -100.0 {
                        self.rumble[c] = flush(self.rumble[c] + 0.004 * (motion::noise(seed + 51 + c as u64, at) - self.rumble[c]));
                    }
                    *v += noise * (motion::noise(seed + 41 + c as u64, at) * now.hiss + self.rumble[c] * now.rumble + click);
                }
            }
            let mut v = F2::new(v[0], v[1]);
            self.peak.tune(m.peak.0, 0.8);
            v = v + F2::splat(now.bump) * self.peak.tick(v).1;
            let share = F2::splat(now.share);
            for (k, q) in [1.848, 0.765].into_iter().enumerate() {
                self.high[k].tune(self.cuts[0], q);
                v = v + share * (self.high[k].tick(v).2 - v);
                self.low[k].tune(self.cuts[1], q);
                v = v + share * (self.low[k].tick(v).0 - v);
            }
            self.lines[0].push(v.a());
            self.lines[1].push(v.b());
            let t = along(into, i);
            let moved = a.wobble.min(2.0) * (ends[slot][0] + (ends[slot][1] - ends[slot][0]) * t);
            moved_ms = moved / RATE * 1000.0;
            let back = (CENTRE as f64 + moved).clamp(8.0, (2 * CENTRE - 8) as f64);
            let dip = dip(m, seed, a.drops, at) * faded;
            io.left[i] = hush(self.lines[0].read(back, &self.table) * dip) as f32;
            io.right[i] = hush(self.lines[1].read(back, &self.table) * dip) as f32;
        }
        io.meters[0] = moved_ms as f32;
        #[cfg(test)]
        super::reverb::space::planted::spoil(io);
    }
}

fn make(_params: &Params) -> Box<dyn Tool> {
    let latency = CENTRE + over::latency(OVER);
    let line = || Line::new(2 * CENTRE);
    Box::new(Media {
        latency,
        up: Upsampler::new(OVER),
        down: Downsampler::new(OVER),
        clean: [line(), line()],
        lines: [line(), line()],
        table: sinc_table(),
        high: [Pair::new(); 2],
        low: [Pair::new(); 2],
        peak: Pair::new(),
        rumble: [0.0; 2],
        cuts: [0.0; 2],
        glide: crate::math::time_coef(80.0, RATE),
        level: 0.0,
        attack: crate::math::time_coef(5.0, RATE),
        release: crate::math::time_coef(150.0, RATE),
        quiet: HOLD + FADE,
        switch: Switch::default(),
    })
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:media",
    version: 1,
    label: "Old speakers and worn media",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["wobble_ms"],
    auto: Auto::LEVEL,
    make,
}];

#[cfg(test)]
mod tests {
    use super::super::chorus::motion::rules::{self, Rules};
    use super::*;
    use crate::testkit::*;

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        for (k, kind) in KINDS.iter().enumerate() {
            let base = format!(r#"{{"kind":"{kind}"}}"#);
            let neutral = format!(r#"{{"kind":"{kind}","wear_pct":0}}"#);
            let busy = format!(r#"{{"kind":"{kind}","wear_pct":100,"noise_pct":150,"wobble_pct":150,"dropouts_pct":200,"seed":7}}"#);
            let quiet = format!(r#"{{"kind":"{kind}","noise_pct":0}}"#);
            rules::every(Rules {
                def: &DEFS[0],
                neutral: Some(&neutral),
                busy: &busy,
                short: &quiet,
                tail: 40_000,
                sweeps: &[("noise_pct", 0.0, 200.0, &base), ("wobble_pct", 0.0, 200.0, &base), ("dropouts_pct", 0.0, 200.0, &base), ("crush_pct", 0.0, 200.0, &base), ("compress_pct", 0.0, 200.0, &base)],
                slow_sweeps: &[("wear_pct", 0.0, 100.0, &base), ("band_pct", 0.0, 200.0, &base), ("kind", k as f64, ((k + 1) % 4) as f64, &base)],
                stepped: (CRUSH, "crush_pct", 0.0, 200.0, &base),
            });
            rules::pieces(&DEFS[0], &[("kind", k as f64), ("wear_pct", 100.0), ("dropouts_pct", 200.0)]);
        }
    }

    fn heard(kind: &str, params: &str, x: &Stereo) -> Vec<f32> {
        let song = one_tool(kind, params, r#""auto_level":false"#, false);
        render(&song, &[("T", x)], x[0].len(), Options::default()).unwrap().post("T")[0].clone()
    }

    /// How far the pitch of a steady tone moves: the spread of the time forty
    /// cycles take, as a share of it.
    fn speed_spread(y: &[f32]) -> f64 {
        let crossings: Vec<f64> = y.windows(2).enumerate().skip(4800).filter(|(_, w)| w[0] < 0.0 && w[1] >= 0.0).map(|(i, w)| i as f64 + (w[0] / (w[0] - w[1])) as f64).collect();
        let spans: Vec<f64> = crossings.windows(41).step_by(10).map(|w| w[40] - w[0]).collect();
        let (low, high) = spans.iter().fold((f64::MAX, 0.0f64), |(l, h), &v| (l.min(v), h.max(v)));
        (high - low) / low
    }

    /// The level of what is left when the tone itself is taken out, in dB.
    fn beside_the_tone(y: &[f32], hz: f64) -> f64 {
        let y = &y[4800..];
        let w = 2.0 * core::f64::consts::PI * hz / RATE;
        let (mut s, mut c) = (0.0, 0.0);
        for (i, &v) in y.iter().enumerate() {
            s += v as f64 * (w * i as f64).sin();
            c += v as f64 * (w * i as f64).cos();
        }
        let (s, c) = (2.0 * s / y.len() as f64, 2.0 * c / y.len() as f64);
        let rest: f64 = y.iter().enumerate().map(|(i, &v)| (v as f64 - s * (w * i as f64).sin() - c * (w * i as f64).cos()).powi(2)).sum();
        10.0 * (rest / y.len() as f64 + 1e-30).log10()
    }

    #[test]
    fn a_tone_wobbles_and_gains_noise_and_a_plain_filter_does_not() {
        let x = crate::testkit::sine(192_000, 1000.0, -12.0);
        for kind in ["radio", "cassette", "record"] {
            let worn = heard("paw:media", &format!(r#"{{"kind":"{kind}","wear_pct":100,"dropouts_pct":0,"crush_pct":0,"compress_pct":0}}"#), &x);
            let still = heard("paw:media", &format!(r#"{{"kind":"{kind}","wear_pct":100,"wobble_pct":0,"noise_pct":0,"dropouts_pct":0,"crush_pct":0,"compress_pct":0}}"#), &x);
            // A radio hardly drifts; tape and vinyl do. The noise alone shifts the
            // crossings by about 2e-4, so each bound sits above that: a radio
            // without wobble scores 2.2e-4, at half wobble 4.3e-4, whole 6.9e-4;
            // tape and vinyl score 8e-3 and more when whole.
            let least = if kind == "radio" { 5e-4 } else { 2e-3 };
            assert!(speed_spread(&worn) > least, "{kind} wobble {}", speed_spread(&worn));
            assert!(speed_spread(&still) < 2e-4, "{kind} still {}", speed_spread(&still));
            assert!(beside_the_tone(&still, 1000.0) < -80.0, "{kind} {}", beside_the_tone(&still, 1000.0));
            let noisy = heard("paw:media", &format!(r#"{{"kind":"{kind}","wear_pct":100,"wobble_pct":0,"dropouts_pct":0,"crush_pct":0,"compress_pct":0}}"#), &x);
            let floor = beside_the_tone(&noisy, 1000.0);
            assert!((-70.0..-30.0).contains(&floor), "{kind} noise {floor}");
            // The fake: noise without wobble stays under the wobble bound.
            assert!(speed_spread(&noisy) < least, "{kind} noise alone {}", speed_spread(&noisy));
        }
        // The fake: an equaliser that only narrows the band fails both.
        let fake = heard("paw:eq", r#"{"bands":[{"id":"a","type":"lowpass","hz":4000},{"id":"b","type":"highpass","hz":200}]}"#, &x);
        assert!(speed_spread(&fake) < 2e-4 && beside_the_tone(&fake, 1000.0) < -80.0);
    }

    #[test]
    fn a_seed_repeats_and_another_differs() {
        let x = crate::testkit::sine(96_000, 440.0, -12.0);
        let run = |seed: u32| heard("paw:media", &format!(r#"{{"wear_pct":100,"dropouts_pct":200,"seed":{seed}}}"#), &x);
        assert_eq!(run(3), run(3));
        assert!(run(3) != run(4));
    }

    #[test]
    fn dropouts_dip_the_level_and_their_control_removes_them() {
        let x = crate::testkit::sine(480_000, 440.0, -12.0);
        let quietest = |share: u32| {
            let y = heard("paw:media", &format!(r#"{{"wear_pct":100,"noise_pct":0,"wobble_pct":0,"compress_pct":0,"crush_pct":0,"dropouts_pct":{share}}}"#), &x);
            y[4800..].chunks_exact(480).map(|w| w.iter().fold(0.0f32, |m, v| m.max(v.abs()))).fold(f32::MAX, f32::min)
        };
        let (with, without) = (quietest(200), quietest(0));
        assert!(with < 0.5 * without, "{with} {without}");
    }
}
