//! pawmusic's built-in instruments: the synth waves, the pluck and the drum kit, one code for the export,
//! Studio's note preview and, later, playing from a keyboard. A host opens an instrument and hands it notes and
//! controls block by block, each at its sample. `engine/CONTRACT.md` describes the interface.
//!
//! Every variant of a sound stays selectable by a setting; the default is what a new track gets.

mod filter;
mod kit;
mod pluck;
mod wave;

use crate::json::Value;
use crate::math::{exp2_fast, floor, round};
use crate::tool::Control;

pub const RATE: f64 = 48000.0;
/// The pitch wheel, volume and expression reach a new value over this many samples, starting at the event.
const RAMP: u32 = 144;
/// Notes sounding at once. One more takes a voice away, which fades out over `STEAL` samples.
pub const VOICES: usize = 128;
const SPARE: usize = 16;
const STEAL: u32 = 192;
/// Semitones of pitch wheel travel.
const BEND: f64 = 2.0;

pub const CONTROLS: &[Control] = &[
    Control::choice("tone", "Wave tone", &["warm", "full", "clean"], 0, "Saw and square. warm: every harmonic, rounded off at the top. full: the whole wave, bright and buzzy. clean: saw and square with the few harmonics they had before."),
    Control::choice("attack", "Pluck attack", &["touch", "alive", "steady"], 0, "touch: repeats differ slightly like a real pick and soft notes are darker. alive: repeats differ, loudness alone follows velocity. steady: every repeat of a note is identical."),
    Control::choice("kit", "Drum kit", &["touch", "classic", "big"], 0, "touch: soft hits are darker, repeats differ and a closed hat stops an open one. classic: the plain kit, every hit of a drum the same. big: deeper kick, fuller snare, metallic cymbals."),
];

/// What one event does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Change {
    /// `velocity` 1 to 127. `variation` picks how this stroke differs from others of its pitch, the same in
    /// every render: hosts use the note's place in the song.
    On { velocity: f32, variation: u32 },
    Off,
    /// -1 to 1.
    Wheel(f32),
    /// A MIDI controller and its value, 0 to 127.
    Control { number: u8, value: f32 },
}

/// One event of a block. A note is named by its channel and `id`: its note-off carries both again.
#[derive(Clone, Copy, Debug)]
pub struct Event {
    /// Samples from the start of the block.
    pub at: u32,
    pub channel: u8,
    pub pitch: u8,
    pub id: u32,
    pub change: Change,
}

/// An instrument that can be played: events change it, `run` sounds it.
pub trait Instrument {
    fn event(&mut self, event: &Event);
    /// The next samples, interleaved stereo, as the events so far leave them.
    fn run(&mut self, out: &mut [f32]);

    /// One block with its events at their samples, in the order of `at`.
    fn block(&mut self, events: &[Event], out: &mut [f32]) {
        let frames = out.len() / 2;
        let mut done = 0;
        for e in events {
            let at = (e.at as usize).min(frames);
            if at > done {
                self.run(&mut out[2 * done..2 * at]);
                done = at;
            }
            self.event(e);
        }
        self.run(&mut out[2 * done..]);
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Voicing {
    Wave,
    Pluck,
    Drum,
}

pub struct Settings {
    pub name: String,
    pub tone: usize,
    pub attack: usize,
    pub kit: usize,
    pub seed: u32,
    pub attack_s: f64,
    pub release_s: f64,
}

impl Settings {
    /// `v`: {"name": "saw", "params": {"tone": "warm", "seed": 1337, "attack_s": 0.005, "release_s": 0.14}}.
    pub fn read(v: &Value) -> Result<Settings, String> {
        let name = v.get("name").str().unwrap_or("pluck").to_string();
        let params = v.get("params");
        let choice = |key: &str| -> Result<usize, String> {
            let c = CONTROLS.iter().find(|c| c.name == key).ok_or("No such setting")?;
            match params.get(key) {
                Value::Str(word) => c.values.iter().position(|w| w == word).ok_or_else(|| format!("'{key}' must be one of: {}", c.values.join(", "))),
                Value::Null => Ok(c.default as usize),
                _ => Err(format!("'{key}' must be one of: {}", c.values.join(", "))),
            }
        };
        let time = |key: &str, default: f64| -> Result<f64, String> {
            match params.get(key) {
                Value::Null => Ok(default),
                x => x.num().filter(|x| x.is_finite() && (0.0..=60.0).contains(x)).ok_or_else(|| format!("'{key}' must be seconds from 0 to 60")),
            }
        };
        let pad = name == "pad";
        Ok(Settings {
            tone: choice("tone")?,
            attack: choice("attack")?,
            kit: choice("kit")?,
            seed: params.get("seed").num().filter(|x| x.is_finite()).map_or(1337, |x| x as i64 as u32),
            attack_s: time("attack_s", if pad { 0.18 } else { 0.005 })?,
            release_s: time("release_s", if pad { 0.35 } else { 0.14 })?,
            name,
        })
    }
}

/// Repeatable chance: the same note draws the same numbers in every render.
#[derive(Clone, Copy)]
pub(crate) struct Dice(u64);

impl Dice {
    pub(crate) fn new(parts: &[u32]) -> Dice {
        let mut h = 0x9e37_79b9_7f4a_7c15u64;
        for &p in parts {
            h = mix(h ^ u64::from(p));
        }
        Dice(h)
    }
    /// 0 to 1, 1 excluded.
    pub(crate) fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        (mix(self.0) >> 11) as f64 / (1u64 << 53) as f64
    }
}

fn mix(mut z: u64) -> u64 {
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

pub(crate) fn hz(pitch: u8) -> f64 {
    440.0 * crate::math::pow(2.0, (f64::from(pitch) - 69.0) / 12.0)
}

#[derive(Clone, Copy)]
struct Ramp {
    now: f64,
    to: f64,
    step: f64,
    left: u32,
}

impl Ramp {
    const fn at(x: f64) -> Ramp {
        Ramp { now: x, to: x, step: 0.0, left: 0 }
    }
    fn set(&mut self, to: f64) {
        self.to = to;
        self.left = RAMP;
        self.step = (to - self.now) / f64::from(RAMP);
    }
    #[inline]
    fn tick(&mut self) -> bool {
        if self.left == 0 {
            return false;
        }
        self.left -= 1;
        self.now = if self.left == 0 { self.to } else { self.now + self.step };
        true
    }
}

#[derive(Clone, Copy)]
struct Channel {
    /// Semitones.
    wheel: Ramp,
    ratio: f64,
    volume: Ramp,
    pedal: bool,
}

const CHANNEL: Channel = Channel { wheel: Ramp::at(0.0), ratio: 1.0, volume: Ramp::at(1.0), pedal: false };

#[derive(Clone, Copy)]
struct Voice {
    voicing: Voicing,
    live: bool,
    channel: u8,
    pitch: u8,
    id: u32,
    /// Order of its note-on.
    born: u64,
    /// Samples played.
    age: u64,
    /// The note was let go while the pedal held it.
    held: bool,
    released: bool,
    /// Samples into the release and the level it started from.
    fall: u32,
    from: f64,
    env: f64,
    /// Samples left of the fade of a voice that was taken away.
    stolen: u32,
    wave: wave::Voice,
    pluck: pluck::Voice,
    drum: kit::Voice,
}

/// The built-in instrument of one track.
pub struct Synth {
    set: Settings,
    wave: wave::Waves,
    pluck: pluck::Strings,
    kit: kit::Kit,
    voices: Vec<Voice>,
    channels: [Channel; 16],
    born: u64,
    attack: u64,
    release: u32,
}

impl Synth {
    pub fn new(set: Settings) -> Synth {
        let voicing = match set.name.as_str() {
            "pluck" => Voicing::Pluck,
            "kit" => Voicing::Drum,
            _ => Voicing::Wave,
        };
        let empty = Voice {
            voicing,
            live: false,
            channel: 0,
            pitch: 0,
            id: 0,
            born: 0,
            age: 0,
            held: false,
            released: false,
            fall: 0,
            from: 0.0,
            env: 0.0,
            stolen: 0,
            wave: wave::Voice::default(),
            pluck: pluck::Voice::default(),
            drum: kit::Voice::default(),
        };
        let slots = VOICES + SPARE;
        let attack = round(set.attack_s * RATE).max(1.0) as u64;
        // A release shorter than 2 ms would click.
        let release = round(set.release_s * RATE).max(96.0) as u32;
        Synth {
            wave: wave::Waves::new(if voicing == Voicing::Wave { &set.name } else { "" }, set.tone),
            pluck: pluck::Strings::new(if voicing == Voicing::Pluck { slots } else { 0 }),
            kit: kit::Kit::new(set.kit, set.seed),
            voices: vec![empty; slots],
            channels: [CHANNEL; 16],
            born: 0,
            attack,
            release,
            set,
        }
    }

    /// Notes still sounding.
    pub fn sounding(&self) -> usize {
        self.voices.iter().filter(|v| v.live).count()
    }

    fn release(v: &mut Voice) {
        if v.live && !v.released {
            v.released = true;
            v.held = false;
            v.fall = 0;
            v.from = v.env;
        }
    }

    /// A free slot, taking the quietest released or else the oldest voice when all are in use.
    fn slot(&mut self) -> usize {
        let playing = self.voices.iter().filter(|v| v.live && v.stolen == 0).count();
        if playing >= VOICES {
            let victim = (0..self.voices.len())
                .filter(|&i| self.voices[i].live && self.voices[i].stolen == 0)
                .min_by(|&a, &b| {
                    let (a, b) = (&self.voices[a], &self.voices[b]);
                    b.released.cmp(&a.released).then_with(|| if a.released { a.env.total_cmp(&b.env) } else { a.born.cmp(&b.born) })
                });
            if let Some(i) = victim {
                self.voices[i].stolen = STEAL;
            }
        }
        (0..self.voices.len()).find(|&i| !self.voices[i].live).unwrap_or_else(|| {
            (0..self.voices.len()).filter(|&i| self.voices[i].stolen > 0).min_by_key(|&i| self.voices[i].stolen).unwrap_or(0)
        })
    }

    fn start(&mut self, e: &Event, velocity: f32, variation: u32) {
        let channel = e.channel & 15;
        let voicing = if channel == 9 || self.set.name == "kit" {
            Voicing::Drum
        } else if self.set.name == "pluck" {
            Voicing::Pluck
        } else {
            Voicing::Wave
        };
        if voicing == Voicing::Drum && self.kit.chokes(e.pitch) {
            for v in &mut self.voices {
                if v.live && v.voicing == Voicing::Drum && kit::Kit::open_hat(v.pitch) {
                    v.drum.choke();
                }
            }
        }
        let i = self.slot();
        self.born += 1;
        let ratio = self.channels[channel as usize].ratio;
        let v = &mut self.voices[i];
        *v = Voice { voicing, live: true, channel, pitch: e.pitch, id: e.id, born: self.born, age: 0, held: false, released: false, fall: 0, from: 0.0, env: 0.0, stolen: 0, ..*v };
        match voicing {
            Voicing::Wave => v.wave = self.wave.voice(e.pitch, velocity, ratio),
            Voicing::Pluck => {
                let mut dice = if self.set.attack == 2 { Dice::new(&[self.set.seed, u32::from(e.pitch)]) } else { Dice::new(&[self.set.seed, u32::from(e.pitch), variation]) };
                v.pluck = self.pluck.voice(i, e.pitch, velocity, self.set.attack == 0, &mut dice);
            }
            Voicing::Drum => v.drum = self.kit.voice(e.pitch, velocity, variation),
        }
    }
}

impl Instrument for Synth {
    fn event(&mut self, e: &Event) {
        let c = (e.channel & 15) as usize;
        match e.change {
            Change::On { velocity, variation } => self.start(e, velocity.clamp(0.0, 127.0), variation),
            Change::Off => {
                let pedal = self.channels[c].pedal;
                if let Some(v) = self.voices.iter_mut().filter(|v| v.live && !v.released && !v.held && v.channel as usize == c && v.id == e.id).min_by_key(|v| v.born) {
                    if v.voicing != Voicing::Drum {
                        if pedal {
                            v.held = true;
                        } else {
                            Self::release(v);
                        }
                    }
                }
            }
            Change::Wheel(x) => self.channels[c].wheel.set(f64::from(x.clamp(-1.0, 1.0)) * BEND),
            Change::Control { number, value } => match number {
                7 | 11 => self.channels[c].volume.set(f64::from(value.clamp(0.0, 127.0)) / 127.0),
                64 => {
                    let down = value >= 64.0;
                    self.channels[c].pedal = down;
                    if !down {
                        for v in self.voices.iter_mut().filter(|v| v.live && v.held && v.channel as usize == c) {
                            Self::release(v);
                        }
                    }
                }
                120 => {
                    for v in self.voices.iter_mut().filter(|v| v.live && v.channel as usize == c && v.stolen == 0) {
                        v.stolen = STEAL;
                    }
                }
                123 => {
                    for v in self.voices.iter_mut().filter(|v| v.channel as usize == c && v.voicing != Voicing::Drum) {
                        Self::release(v);
                    }
                }
                _ => {}
            },
        }
    }

    fn run(&mut self, out: &mut [f32]) {
        // Voices start and controls move only between runs, so what is idle now stays idle.
        let used = self.voices.iter().rposition(|v| v.live).map_or(0, |i| i + 1);
        let moving = self.channels.iter().any(|ch| ch.wheel.left > 0 || ch.volume.left > 0);
        for frame in out.chunks_exact_mut(2) {
            if moving {
                for ch in &mut self.channels {
                    if ch.wheel.tick() {
                        ch.ratio = exp2_fast(ch.wheel.now / 12.0);
                    }
                    ch.volume.tick();
                }
            }
            let mut sum = [0.0f64; 2];
            for (i, v) in self.voices[..used].iter_mut().enumerate() {
                if !v.live {
                    continue;
                }
                let ch = &self.channels[v.channel as usize];
                let mut gain = ch.volume.now;
                let mut y = match v.voicing {
                    Voicing::Drum => {
                        let Some(y) = self.kit.run(&mut v.drum) else {
                            v.live = false;
                            continue;
                        };
                        y
                    }
                    voicing => {
                        v.env = if v.released {
                            if v.fall >= self.release {
                                v.live = false;
                                continue;
                            }
                            let left = 1.0 - f64::from(v.fall) / f64::from(self.release - 1);
                            v.fall += 1;
                            v.from * left * crate::math::sqrt(left)
                        } else if v.age + 1 < self.attack {
                            v.age as f64 / (self.attack - 1) as f64
                        } else {
                            1.0
                        };
                        gain *= v.env;
                        if voicing == Voicing::Pluck {
                            self.pluck.run(i, &mut v.pluck)
                        } else {
                            self.wave.run(&mut v.wave, ch.ratio)
                        }
                    }
                };
                v.age += 1;
                if v.stolen > 0 {
                    v.stolen -= 1;
                    gain *= f64::from(v.stolen) / f64::from(STEAL);
                    if v.stolen == 0 {
                        v.live = false;
                    }
                }
                y[0] *= gain;
                y[1] *= gain;
                sum[0] += y[0];
                sum[1] += y[1];
            }
            frame[0] = sum[0] as f32;
            frame[1] = sum[1] as f32;
        }
    }
}

/// Whole samples from 0 to 1 of a position, for the oscillators.
#[inline]
pub(crate) fn wrap(x: f64) -> f64 {
    x - floor(x)
}

#[cfg(test)]
mod tests;
