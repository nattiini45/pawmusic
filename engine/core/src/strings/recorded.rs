//! The recorded strings. Every pick is a recording from a sample bank, and a string keeps what is still
//! sounding on it: the next pick rests on it for a few milliseconds, takes part of it away (more of the
//! high partials) and adds its own stroke. A new fret changes the pitch of everything on the string.

use super::plan::{Kind, Stroke};
use super::sinc::Table;
use super::{release_db, Dice, Settings, FED, FEED_STEP, RATE, STRINGS};
use crate::json::Value;
use crate::math::{db_to_lin, exp, exp2_fast, flush32, gain_fast, pow, PI};

const PER: usize = 5;
const LINE: usize = 256;
const EVERY: u32 = 16;
const END_FADE: f64 = 512.0;
/// Frames of a recording per entry of its loudness outline.
const BLOCK: usize = 2048;

/// One recording of a bank, as the host read it from the SFZ.
pub struct Region {
    lo: i32,
    hi: i32,
    center: i32,
    /// Cents the recording is raised by.
    tune: f64,
    lovel: i32,
    hivel: i32,
    gain: f64,
    /// Share of the level that follows velocity, as the SFZ's amp_veltrack.
    veltrack: f64,
    /// The string it was recorded on, lowest 0; -1 when the bank does not say.
    string: i32,
    /// First and last frame of the loop; no loop when the last is not after the first.
    loop_start: usize,
    loop_end: usize,
}

pub fn regions(v: &Value) -> Result<Vec<Region>, String> {
    let list = v.arr();
    if list.is_empty() {
        return Err("The sample bank has no recordings".into());
    }
    list.iter()
        .map(|r| {
            let num = |key: &str, or: f64| r.get(key).num().filter(|x| x.is_finite()).unwrap_or(or);
            let center = num("center", -1.0);
            if !(0.0..=127.0).contains(&center) {
                return Err("A recording needs the note it was played at".to_string());
            }
            Ok(Region {
                lo: num("lo", center) as i32,
                hi: num("hi", center) as i32,
                center: center as i32,
                tune: num("tune", 0.0),
                lovel: num("lovel", 1.0) as i32,
                hivel: num("hivel", 127.0) as i32,
                gain: db_to_lin(num("db", 0.0).clamp(-96.0, 24.0)),
                veltrack: (num("veltrack", 100.0) / 100.0).clamp(0.0, 1.0),
                string: num("string", -1.0) as i32,
                loop_start: num("loop_start", 0.0).max(0.0) as usize,
                loop_end: num("loop_end", 0.0).max(0.0) as usize,
            })
        })
        .collect()
}

/// Gives every stroke its recording and returns the ones the part needs. Recordings that fit a note
/// equally well take turns, never the same one twice in a row.
pub fn choose(regions: &[Region], strokes: &mut [Stroke]) -> Vec<usize> {
    let labelled = regions.iter().all(|r| r.string >= 0);
    let mut last = [usize::MAX; 128];
    let mut turns = [0u32; 128];
    let mut used = vec![false; regions.len()];
    let mut fits: Vec<usize> = Vec::new();
    for k in strokes.iter_mut() {
        let pitch = k.pitch.clamp(0, 127);
        let vel = (k.vel + 0.5) as i32;
        let cost = |r: &Region| {
            let layer = (r.lovel - vel).max(vel - r.hivel).max(0);
            let away = 4 * (r.center - pitch).abs();
            let off = if labelled { away + (r.string - k.string as i32).abs() } else { 1000 * (r.lo - pitch).max(pitch - r.hi).max(0) + away };
            (layer, off)
        };
        let Some(best) = regions.iter().map(&cost).min() else { continue };
        fits.clear();
        fits.extend((0..regions.len()).filter(|&i| cost(&regions[i]) == best));
        let slot = pitch as usize;
        let mut at = (turns[slot] + (k.seed >> 7)) as usize % fits.len();
        if fits.len() > 1 && fits[at] == last[slot] {
            at = (at + 1) % fits.len();
        }
        last[slot] = fits[at];
        turns[slot] = turns[slot].wrapping_add(1);
        k.region = fits[at];
        used[fits[at]] = true;
    }
    (0..regions.len()).filter(|&i| used[i]).collect()
}

#[derive(Clone, Copy)]
struct Voice {
    region: usize,
    at: f64,
    speed: f64,
    detune: f64,
    gain: f32,
    gain_to: f32,
    cut: f32,
    cut_to: f32,
    touch: u32,
    /// dB taken off so far.
    fall: f32,
    /// dB per second added by the picks that rested on it.
    extra: f32,
    age: f32,
    fade_in: f32,
    tilt: f32,
    comb: f32,
    delay: usize,
    write: usize,
    /// The level the stroke started at, and the gain no hammer-on passes.
    struck: f32,
    limit: f32,
    line: [[f32; LINE]; 2],
    split: [f32; 2],
    low: [f32; 2],
    stopping: bool,
    live: bool,
}

impl Voice {
    const OFF: Voice = Voice {
        region: 0,
        at: 0.0,
        speed: 1.0,
        detune: 0.0,
        gain: 0.0,
        gain_to: 0.0,
        cut: 0.0,
        cut_to: 0.0,
        touch: 0,
        fall: 0.0,
        extra: 0.0,
        age: 0.0,
        fade_in: 0.0,
        tilt: 1.0,
        comb: 0.0,
        delay: 2,
        write: 0,
        struck: 0.0,
        limit: 0.0,
        line: [[0.0; LINE]; 2],
        split: [0.0; 2],
        low: [0.0; 2],
        stopping: false,
        live: false,
    };

    fn loudness(&self) -> f32 {
        self.gain_to * gain_fast(-f64::from(self.fall)) as f32
    }
}

/// What all voices of one string share: the length it is stopped at and whether a finger holds it.
#[derive(Clone, Copy)]
struct Wire {
    note: f64,
    target: f64,
    step: f64,
    slide_from: f64,
    slide_left: u32,
    slide_len: u32,
    chan: u8,
    fret: i32,
    released: bool,
    /// The voice of the last stroke.
    newest: usize,
}

pub struct Recorded {
    regions: Vec<Region>,
    data: Vec<(Vec<f32>, usize)>,
    /// For every block of a recording, the loudest sample from there to its end.
    loud: Vec<Vec<f32>>,
    voices: Vec<Voice>,
    wires: [Wire; STRINGS],
    touch: f64,
    ring: f64,
    variation: f32,
    high: [f32; 2],
    high_k: f32,
    tick: u32,
    table: Table,
}

fn pole(hz: f32) -> f32 {
    1.0 - exp(-2.0 * PI * f64::from(hz) / RATE) as f32
}

impl Recorded {
    pub fn new(set: &Settings, regions: Vec<Region>, zeros: usize) -> Recorded {
        let bass = set.tuning.iter().any(|&p| p < 36);
        let wire = Wire { note: 40.0, target: 40.0, step: 0.0, slide_from: 40.0, slide_left: 0, slide_len: 1, chan: 0, fret: 0, released: false, newest: 0 };
        Recorded {
            data: regions.iter().map(|_| (Vec::new(), 1)).collect(),
            loud: regions.iter().map(|_| Vec::new()).collect(),
            regions,
            voices: vec![Voice::OFF; STRINGS * PER],
            wires: [wire; STRINGS],
            touch: set.get("touch"),
            ring: set.get("ring"),
            variation: set.get("variation") as f32,
            high: [0.0; 2],
            high_k: pole(if bass { 20.0 } else { 40.0 }),
            tick: 0,
            table: Table::new(zeros),
        }
    }

    pub fn sample(&mut self, id: usize, data: Vec<f32>, channels: usize) -> Result<(), String> {
        if id >= self.data.len() || !(1..=2).contains(&channels) || data.len() < channels || data.len() % channels != 0 {
            return Err("That is not a recording of this bank".into());
        }
        if data.iter().any(|x| !x.is_finite()) {
            return Err("A recording of the bank has bad numbers".into());
        }
        let mut loud: Vec<f32> = data.chunks(BLOCK * channels).map(|block| block.iter().fold(0.0, |m: f32, x| m.max(x.abs()))).collect();
        for i in (1..loud.len()).rev() {
            loud[i - 1] = loud[i - 1].max(loud[i]);
        }
        self.loud[id] = loud;
        self.data[id] = (data, channels);
        Ok(())
    }

    pub fn ready(&self, needs: &[usize]) -> Result<(), String> {
        match needs.iter().find(|&&i| self.data[i].0.is_empty()) {
            Some(i) => Err(format!("Recording {i} of the bank was not handed over")),
            None => Ok(()),
        }
    }

    pub fn release(&mut self, string: usize) {
        self.wires[string].released = true;
    }

    pub fn stroke(&mut self, k: &Stroke) {
        let mut dice = Dice::new(k.seed);
        let var = self.variation;
        let v = k.vel / 127.0;
        let pitch = f64::from(k.pitch);
        let first = k.string * PER;
        let sounding = self.voices[first..first + PER].iter().any(|x| x.live && !x.stopping);
        let wire = &mut self.wires[k.string];
        wire.chan = k.chan;
        wire.fret = k.fret;
        wire.released = false;
        wire.slide_left = 0;
        wire.target = pitch;
        if sounding && k.kind == Kind::Slide {
            let steps = (pitch - wire.note).abs();
            wire.slide_from = wire.note;
            wire.slide_len = ((0.05 + 0.014 * steps) * RATE) as u32;
            wire.slide_left = wire.slide_len;
            return;
        }
        if sounding && k.kind == Kind::Hammer {
            wire.step = (pitch - wire.note).abs() / (0.004 * RATE);
            let x = &mut self.voices[first + wire.newest];
            if x.live && !x.stopping {
                let region = &self.regions[x.region];
                let from = if region.loop_end > region.loop_start { x.at.min(region.loop_start as f64) } else { x.at };
                let loud = &self.loud[x.region];
                let here = loud[(from as usize / BLOCK).min(loud.len() - 1)];
                x.gain_to = (FED * x.struck / here.max(1e-6)).min(x.limit).clamp(x.gain_to, x.gain_to * FEED_STEP);
                x.touch = x.touch.max(96);
            }
            return;
        }
        let contact = ((0.0042 - 0.0022 * v) * (1.0 + 0.3 * f64::from(var * dice.next())) * RATE) as u32;
        let touch = self.touch;
        let keep = ((1.0 - touch) * (1.0 + 0.35 * f64::from(var * dice.next())) + 0.08 * (1.0 - touch * touch * touch * touch)).clamp(0.02, 0.95) as f32;
        let dull = (1700.0 + 2600.0 * (1.0 - touch) + 500.0 * f64::from(var * dice.next())) as f32;
        wire.note = pitch;
        for x in &mut self.voices[first..first + PER] {
            if x.live && !x.stopping {
                x.touch = contact.max(1);
                x.gain_to *= keep;
                x.cut_to = x.cut.min(dull);
                x.extra += (5.0 * touch) as f32;
            }
        }
        let Some(region) = self.regions.get(k.region) else { return };
        let held = &mut self.voices[first..first + PER];
        if held.iter().filter(|x| x.live && !x.stopping).count() >= PER - 1 {
            if let Some(x) = held.iter_mut().filter(|x| x.live && !x.stopping).min_by(|a, b| a.loudness().total_cmp(&b.loudness())) {
                x.stopping = true;
            }
        }
        let slot = held.iter().position(|x| !x.live).unwrap_or_else(|| {
            held.iter().enumerate().min_by(|a, b| a.1.loudness().total_cmp(&b.1.loudness())).map_or(0, |(i, _)| i)
        });
        let x = &mut held[slot];
        *x = Voice::OFF;
        let level = region.gain * (1.0 - region.veltrack + region.veltrack * v * v) * exp(0.069 * f64::from(var * dice.next()));
        let picked = k.kind == Kind::Pick;
        x.region = k.region;
        x.at = if picked { 0.0 } else { (0.03 * RATE).min(self.data[k.region].0.len() as f64 / 4.0) };
        x.detune = 0.025 * f64::from(var * dice.next());
        x.gain = (level * if picked { 1.0 } else { 0.6 }) as f32;
        x.gain_to = x.gain;
        let loud = &self.loud[k.region];
        x.struck = x.gain * loud.get(x.at as usize / BLOCK).copied().unwrap_or(0.0);
        x.limit = 4.0 * x.gain;
        x.cut = (9000.0 + 9000.0 * v) as f32;
        x.cut_to = x.cut;
        x.fade_in = if picked { 1.0 / 64.0 } else { 1.0 / 240.0 };
        x.tilt = 1.0 + 0.28 * var * dice.next() + if k.down { 0.05 } else { -0.05 } * var;
        x.comb = 0.22 * var * dice.next();
        let hz = 440.0 * pow(2.0, (pitch - 69.0) / 12.0);
        x.delay = (((0.11 + 0.05 * f64::from(dice.next())) * RATE / hz) as usize).clamp(2, LINE - 1);
        x.live = true;
        self.wires[k.string].newest = slot;
        self.tune(k.string, &[0.0; 16]);
    }

    fn tune(&mut self, string: usize, wheel: &[f32; 16]) {
        let wire = &self.wires[string];
        let bent = wire.note + f64::from(wheel[wire.chan as usize]);
        for x in &mut self.voices[string * PER..(string + 1) * PER] {
            if x.live {
                let r = &self.regions[x.region];
                x.speed = exp2_fast((bent - f64::from(r.center) + r.tune / 100.0 + x.detune) / 12.0);
            }
        }
    }

    fn update(&mut self, wheel: &[f32; 16]) {
        for i in 0..STRINGS {
            let w = &mut self.wires[i];
            if w.slide_left > 0 {
                w.slide_left = w.slide_left.saturating_sub(EVERY);
                let steps = w.target - w.slide_from;
                let along = (1.0 - f64::from(w.slide_left) / f64::from(w.slide_len)) * steps.abs();
                let fret = along.floor() + ((along.fract() - 0.6).max(0.0) / 0.4);
                w.note = if w.slide_left == 0 { w.target } else { w.slide_from + fret * steps.signum() };
            } else if w.note != w.target {
                let by = w.step * f64::from(EVERY);
                w.note = if (w.target - w.note).abs() <= by { w.target } else { w.note + by * (w.target - w.note).signum() };
            }
            self.tune(i, wheel);
        }
    }

    /// One stereo frame.
    pub fn run(&mut self, palm: f32, wheel: &[f32; 16]) -> [f32; 2] {
        if self.tick % EVERY == 0 {
            self.update(wheel);
        }
        self.tick = self.tick.wrapping_add(1);
        let dt = (1.0 / RATE) as f32;
        let mute = palm * palm;
        let ring = self.ring;
        let split_k = pole(2200.0);
        let mut y = [0.0f32; 2];
        for (i, x) in self.voices.iter_mut().enumerate() {
            if !x.live {
                continue;
            }
            let wire = &self.wires[i / PER];
            if x.touch > 0 {
                let a = 1.0 / x.touch as f32;
                x.gain += (x.gain_to - x.gain) * a;
                x.cut += (x.cut_to - x.cut) * a;
                x.touch -= 1;
            }
            if x.stopping {
                x.gain *= 0.95;
                x.gain_to = x.gain;
                x.touch = 0;
            }
            x.age += x.fade_in;
            let let_go = if wire.released { release_db(ring, wire.fret) as f32 } else { 0.0 };
            x.fall += dt * (x.extra + mute * 90.0 + let_go);
            let region = &self.regions[x.region];
            let (data, channels) = &self.data[x.region];
            let frames = data.len() / channels;
            let looped = region.loop_end > region.loop_start && region.loop_end < frames;
            let mut end = 1.0f32;
            if looped {
                let past = x.at - (region.loop_end + 1) as f64;
                if past >= 0.0 {
                    x.at = region.loop_start as f64 + past;
                }
            } else {
                let left = frames as f64 - x.at;
                if left <= 0.0 {
                    x.live = false;
                    continue;
                }
                if left < END_FADE {
                    end = (left / END_FADE) as f32;
                }
            }
            if x.fall > 66.0 || (x.touch == 0 && x.gain < 1e-5) {
                x.live = false;
                continue;
            }
            let mut s = self.table.read(data, *channels, x.at, x.speed);
            x.at += x.speed;
            let cut = (x.cut * (1.0 - 0.86 * mute)).max(400.0);
            let k = pole(cut);
            let onto = x.age.min(1.0);
            let g = x.gain * gain_fast(-f64::from(x.fall)) as f32 * onto * onto * (3.0 - 2.0 * onto) * end;
            let back = x.write.wrapping_sub(x.delay) % LINE;
            for c in 0..2 {
                x.line[c][x.write] = s[c];
                s[c] -= x.comb * x.line[c][back];
                x.split[c] = flush32(x.split[c] + split_k * (s[c] - x.split[c]));
                let shaped = x.split[c] + x.tilt * (s[c] - x.split[c]);
                x.low[c] = flush32(x.low[c] + k * (shaped - x.low[c]));
                y[c] += x.low[c] * g;
            }
            x.write = (x.write + 1) % LINE;
        }
        for c in 0..2 {
            self.high[c] = flush32(self.high[c] + self.high_k * (y[c] - self.high[c]));
            y[c] -= self.high[c];
        }
        y
    }
}
