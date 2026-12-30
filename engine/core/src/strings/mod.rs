//! pawmusic's string instruments: a guitar or bass whose strings keep their state from one stroke to the
//! next. `plan` gives every note a string and a way of playing it, and `modelled` or `recorded` sounds them.
//! The host hands over the whole part, so the fingering sees what comes next.

pub mod modelled;
pub mod plan;
pub mod recorded;
mod sinc;

use crate::json::{self, n, obj, s, Value};
use crate::tool::Control;

pub const RATE: f64 = 48000.0;
pub const STRINGS: usize = 8;
/// A full strum of a loud bank stays under full scale.
const HEADROOM_DB: f64 = -8.0;
/// A hammer-on feeds a faded string back toward this share of the level its pick started at, and no higher.
const FED: f32 = 0.5;
/// The most one hammer-on multiplies what is sounding by.
const FEED_STEP: f32 = 1.12;

pub const SHARED: &[Control] = &[
    Control::choice("fingering", "Fingering", &["auto", "channels"], 0, "auto chooses a string for every note; channels lets MIDI channels 2 to 9 name the string, lowest first, and leaves channel 1 automatic."),
    Control::linear("position", "Hand position", "fret", -1.0, 19.0, -1.0, 1.0, "Fret the hand stays near. -1 lets the part decide."),
    Control::linear("strum_ms", "Strum spread", "ms", 0.0, 80.0, 12.0, 1.0, "Time from the first to the last string of a chord. 0 strikes them together."),
    Control::switch("legato", "Hammer-ons from overlaps", true, "A note overlapping the one before on its string, up to two semitones away, is hammered on or pulled off without a new pick. CC68 does it for any step, CC65 slides instead."),
    Control::linear("bend_range", "Wheel range", "st", 1.0, 24.0, 2.0, 1.0, "Semitones of pitch wheel travel."),
    Control::linear("touch", "Pick damping", "", 0.0, 1.0, 0.85, 0.01, "How much of a still ringing string the next pick stops as it lands. Low lets strokes pile up."),
    Control::linear("ring", "Ring after release", "", 0.0, 1.0, 0.35, 0.01, "How long a released note still sounds. 1 lets it ring like an open string."),
    Control::linear("mute", "Palm mute", "", 0.0, 1.0, 0.0, 0.01, "Hand on the strings at the bridge for the whole part. CC74 does it note by note."),
    Control::linear("variation", "Stroke variation", "", 0.0, 1.0, 1.0, 0.01, "How much one stroke differs from the next. Renders repeat exactly at any value."),
    Control::linear("level_db", "Level", "dB", -24.0, 12.0, 0.0, 0.1, "Output level."),
];

pub const MODELLED: &[Control] = &[
    Control::choice("style", "Played with", &["pick", "fingers"], 0, "A pick is sharp and bright; fingers are rounder and softer."),
    Control::linear("pick_position", "Pick position", "", 0.04, 0.45, 0.16, 0.01, "Where the string is struck, as a share of its open length from the bridge. Small is thin and nasal, large is round."),
    Control::linear("pickup_position", "Pickup position", "", 0.03, 0.4, 0.08, 0.01, "Where the pickup sits, as a share of the open length from the bridge. Small is a bridge pickup, large a neck pickup."),
    Control::linear("hardness", "Hardness", "", 0.0, 1.0, 0.5, 0.01, "Soft round edge to hard sharp tip."),
    Control::linear("sustain", "Sustain", "x", 0.25, 4.0, 1.0, 0.05, "Scales how long the strings ring."),
    Control::log("tone_hz", "Pickup tone", "Hz", 800.0, 8000.0, 4200.0, 1.0, "Resonance of the pickup and cable. Lower is darker."),
    Control::linear("noise", "Pick noise", "", 0.0, 2.0, 1.0, 0.05, "Scrape of the pick or finger on the string."),
    Control::linear("sympathy", "Sympathetic strings", "", 0.0, 1.0, 0.25, 0.01, "How much sounding strings set the others off through the bridge."),
];

pub const RECORDED: &[Control] = &[
    Control::choice("high_notes", "High notes", &["clear", "soft"], 0, "Notes above their recording's pitch. clear: the full top, without false tones. soft: the very highest overtones a little softer, with a faint trace of them."),
];

pub fn controls(engine: &str) -> impl Iterator<Item = &'static Control> {
    SHARED.iter().chain(if engine == "modelled" { MODELLED } else { RECORDED })
}

/// How fast a note that was let go dies, in dB per second. An open string has no fretting finger to stop it.
pub fn release_db(ring: f64, fret: i32) -> f64 {
    (8.0 + 400.0 * (1.0 - ring) * (1.0 - ring)) * if fret == 0 { 0.7 } else { 1.0 }
}

/// The settings of one part, by control name. Choices are stored as their position in the list.
pub struct Settings {
    pub values: Vec<(&'static str, f64)>,
    pub tuning: Vec<i32>,
}

impl Settings {
    pub fn read(engine: &str, v: &Value, tuning: &Value) -> Result<Settings, String> {
        let mut values: Vec<(&'static str, f64)> = controls(engine).map(|c| (c.name, c.default)).collect();
        for (key, given) in v.obj() {
            let c = controls(engine).find(|c| c.name == key).ok_or_else(|| {
                format!("The {engine} strings have no setting '{key}'. They have: {}", controls(engine).map(|c| c.name).collect::<Vec<_>>().join(", "))
            })?;
            let x = match given {
                Value::Str(word) => c.values.iter().position(|w| w == word).map(|i| i as f64).ok_or_else(|| format!("'{key}' must be one of: {}", c.values.join(", ")))?,
                Value::Bool(b) if matches!(c.scale, crate::tool::Scale::Switch) => f64::from(u8::from(*b)),
                Value::Num(x) if x.is_finite() && *x >= c.min && *x <= c.max => *x,
                _ => return Err(format!("'{key}' must be a number from {} to {}", c.min, c.max)),
            };
            if let Some(slot) = values.iter_mut().find(|(k, _)| k == key) {
                slot.1 = x;
            }
        }
        let tuning: Vec<i32> = tuning.arr().iter().filter_map(Value::num).map(|x| x as i32).collect();
        if !(1..=STRINGS).contains(&tuning.len()) || tuning.iter().any(|p| !(12..=100).contains(p)) {
            return Err(format!("A tuning names 1 to {STRINGS} open strings as MIDI notes from 12 to 100"));
        }
        Ok(Settings { values, tuning })
    }

    pub fn get(&self, name: &str) -> f64 {
        self.values.iter().find(|(k, _)| *k == name).map_or(0.0, |(_, v)| *v)
    }
}

/// Repeatable chance: the same stroke varies the same way in every render.
#[derive(Clone, Copy)]
pub struct Dice(u32);

impl Dice {
    pub fn new(seed: u32) -> Dice {
        Dice(seed | 1)
    }
    /// -1 to 1.
    pub fn next(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        (self.0 & 0xFF_FFFF) as f32 * (2.0 / 16_777_216.0) - 1.0
    }
}

#[derive(Clone, Copy)]
enum Event {
    Wheel(u8, f32),
    Control(u8, u8, f32),
    Release(usize),
    Stroke(usize),
}

enum Sound {
    Modelled(Box<modelled::Modelled>),
    Recorded(Box<recorded::Recorded>),
}

/// One planned part being played.
pub struct Instrument {
    pub strokes: Vec<plan::Stroke>,
    pub report: plan::Report,
    events: Vec<(i64, Event)>,
    next: usize,
    frame: i64,
    sound: Sound,
    pedal: [bool; 16],
    held: [Option<usize>; STRINGS],
    wheel: [f32; 16],
    palm_to: f32,
    palm: f32,
    express_to: f32,
    express: f32,
    base_mute: f32,
    gain: f32,
    bend_range: f32,
}

impl Instrument {
    /// `song`: {"engine", "settings", "tuning", "quarter", "notes": [[start, end, pitch, velocity, channel]],
    /// "controls": [[frame, number, channel, value]], "regions": [...]} with times in samples. A control number
    /// of -1 is the pitch wheel, value -1 to 1.
    pub fn new(text: &str) -> Result<Instrument, String> {
        let v = json::parse(text)?;
        let engine = v.get("engine").str().unwrap_or("");
        if engine != "modelled" && engine != "recorded" {
            return Err("The strings are 'modelled' or 'recorded'".into());
        }
        let set = Settings::read(engine, v.get("settings"), v.get("tuning"))?;
        let quarter = v.get("quarter").num().filter(|q| q.is_finite() && *q > 0.0).ok_or("The song has no tempo")?;
        let number = |row: &Value, i: usize| row.arr().get(i).and_then(Value::num).filter(|x| x.is_finite());
        let mut notes = Vec::new();
        for row in v.get("notes").arr() {
            let (Some(start), Some(end), Some(pitch), Some(vel)) = (number(row, 0), number(row, 1), number(row, 2), number(row, 3)) else {
                return Err("A note is [start, end, pitch, velocity, channel]".into());
            };
            notes.push(plan::Note { start: start as i64, end: (end as i64).max(start as i64 + 1), pitch: (pitch as i32).clamp(0, 127), vel: vel.clamp(1.0, 127.0), chan: number(row, 4).unwrap_or(0.0) as u8 & 15 });
        }
        let mut controls = Vec::new();
        for row in v.get("controls").arr() {
            let (Some(at), Some(num), Some(chan), Some(value)) = (number(row, 0), number(row, 1), number(row, 2), number(row, 3)) else {
                return Err("A control is [frame, number, channel, value]".into());
            };
            controls.push(plan::Ctl { at: at as i64, number: num as i32, chan: chan as u8 & 15, value });
        }
        controls.sort_by_key(|c| c.at);
        let (mut strokes, mut report) = plan::plan(&notes, &controls, &set, quarter);
        let sound = if engine == "modelled" {
            Sound::Modelled(Box::new(modelled::Modelled::new(&set)))
        } else {
            let regions = recorded::regions(v.get("regions"))?;
            report.needs = recorded::choose(&regions, &mut strokes);
            let zeros = match (v.get("v").num().unwrap_or(1.0) >= 2.0, set.get("high_notes") > 0.0) {
                (false, _) => 0,
                (true, false) => sinc::ZEROS,
                (true, true) => sinc::SOFT_ZEROS,
            };
            Sound::Recorded(Box::new(recorded::Recorded::new(&set, regions, zeros)))
        };
        let mut events: Vec<(i64, Event)> = Vec::with_capacity(controls.len() + 2 * strokes.len());
        for c in &controls {
            events.push((c.at, if c.number < 0 { Event::Wheel(c.chan, c.value.clamp(-1.0, 1.0) as f32) } else { Event::Control(c.number as u8, c.chan, (c.value / 127.0).clamp(0.0, 1.0) as f32) }));
        }
        for (i, k) in strokes.iter().enumerate() {
            events.push((k.at, Event::Stroke(i)));
            if let Some(at) = k.release {
                events.push((at, Event::Release(i)));
            }
        }
        let rank = |e: &Event| match e {
            Event::Wheel(..) | Event::Control(..) => 0,
            Event::Release(_) => 1,
            Event::Stroke(_) => 2,
        };
        events.sort_by_key(|(at, e)| (*at, rank(e)));
        let base_mute = set.get("mute") as f32;
        Ok(Instrument {
            strokes,
            report,
            events,
            next: 0,
            frame: 0,
            sound,
            pedal: [false; 16],
            held: [None; STRINGS],
            wheel: [0.0; 16],
            palm_to: 0.0,
            palm: base_mute,
            express_to: 1.0,
            express: 1.0,
            base_mute,
            gain: crate::math::db_to_lin(set.get("level_db") + HEADROOM_DB) as f32,
            bend_range: set.get("bend_range") as f32,
        })
    }

    /// The plan as the host reads it: the recordings to hand over, and each note's string, fret and stroke.
    pub fn summary(&self) -> String {
        let strokes = self.strokes.iter().map(|k| {
            Value::Arr(vec![n(k.note as f64), n(k.string as f64), n(k.fret as f64), s(k.kind.name()), n(k.at as f64)])
        }).collect();
        json::text(&obj(vec![
            ("needs", Value::Arr(self.report.needs.iter().map(|&i| n(i as f64)).collect())),
            ("out_of_range", n(self.report.out_of_range as f64)),
            ("crowded", n(self.report.crowded as f64)),
            ("strokes", Value::Arr(strokes)),
        ]))
    }

    /// Hands over a recording the plan needs: `frames` of interleaved audio with 1 or 2 channels at 48 kHz.
    pub fn sample(&mut self, id: usize, data: Vec<f32>, channels: usize) -> Result<(), String> {
        match &mut self.sound {
            Sound::Recorded(r) => r.sample(id, data, channels),
            Sound::Modelled(_) => Err("The modelled strings take no recordings".into()),
        }
    }

    pub fn ready(&self) -> Result<(), String> {
        match &self.sound {
            Sound::Recorded(r) => r.ready(&self.report.needs),
            Sound::Modelled(_) => Ok(()),
        }
    }

    fn release(&mut self, stroke: usize) {
        let k = &self.strokes[stroke];
        let string = k.string;
        if self.held[string] != Some(stroke) {
            return;
        }
        if self.pedal[k.chan as usize] {
            return;
        }
        self.held[string] = None;
        match &mut self.sound {
            Sound::Modelled(m) => m.release(string),
            Sound::Recorded(r) => r.release(string),
        }
    }

    fn dispatch(&mut self, e: Event) {
        match e {
            Event::Wheel(c, x) => self.wheel[c as usize] = x * self.bend_range,
            Event::Control(number, chan, x) => match number {
                11 => self.express_to = x,
                74 => self.palm_to = x,
                64 => {
                    let down = x >= 0.5;
                    self.pedal[chan as usize] = down;
                    if !down {
                        for string in 0..STRINGS {
                            let Some(i) = self.held[string] else { continue };
                            let k = &self.strokes[i];
                            if k.chan == chan && k.end <= self.frame {
                                self.release(i);
                            }
                        }
                    }
                }
                120 | 123 => {
                    for string in 0..STRINGS {
                        if self.held[string].is_some_and(|i| self.strokes[i].chan == chan) {
                            self.held[string] = None;
                            match &mut self.sound {
                                Sound::Modelled(m) => m.release(string),
                                Sound::Recorded(r) => r.release(string),
                            }
                        }
                    }
                }
                _ => {}
            },
            Event::Release(i) => self.release(i),
            Event::Stroke(i) => {
                let k = self.strokes[i];
                self.held[k.string] = Some(i);
                match &mut self.sound {
                    Sound::Modelled(m) => m.stroke(&k, &self.wheel),
                    Sound::Recorded(r) => r.stroke(&k),
                }
            }
        }
    }

    /// The next `out.len() / 2` frames as interleaved stereo. Allocates nothing.
    pub fn render(&mut self, out: &mut [f32]) {
        let slew = (1.0 / (0.008 * RATE)) as f32;
        for frame in out.chunks_exact_mut(2) {
            while let Some(&(at, e)) = self.events.get(self.next) {
                if at > self.frame {
                    break;
                }
                self.dispatch(e);
                self.next += 1;
            }
            self.palm += (self.palm_to.max(self.base_mute) - self.palm) * slew;
            self.express += (self.express_to - self.express) * slew;
            let [l, r] = match &mut self.sound {
                Sound::Modelled(m) => {
                    let y = m.run(self.palm, &self.wheel);
                    [y, y]
                }
                Sound::Recorded(x) => x.run(self.palm, &self.wheel),
            };
            let g = self.gain * self.express;
            frame[0] = l * g;
            frame[1] = r * g;
            self.frame += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BEAT: i64 = 24000;

    fn tone(hz: f64) -> Vec<f32> {
        (0..96000).map(|i| { let t = i as f64 / RATE; (0.4 * crate::math::sin(2.0 * crate::math::PI * hz * t) * crate::math::exp(-t) * (t * 2000.0).min(1.0)) as f32 }).collect()
    }

    /// Two recordings, an E on the low string and an A above it, as pure decaying tones.
    fn open(engine: &str, settings: &str, notes: &str, controls: &str) -> Instrument {
        let regions = if engine == "recorded" { r#", "regions": [{"center": 52, "lo": 0, "hi": 54}, {"center": 57, "lo": 55, "hi": 127}]"# } else { "" };
        let text = format!(r#"{{"engine": "{engine}", "settings": {settings}, "tuning": [40, 45, 50, 55, 59, 64], "quarter": {BEAT}, "notes": {notes}, "controls": {controls}{regions}}}"#);
        let mut part = Instrument::new(&text).unwrap();
        for (i, hz) in [(0, 164.814), (1, 220.0)] {
            if part.report.needs.contains(&i) {
                part.sample(i, tone(hz), 1).unwrap();
            }
        }
        part.ready().unwrap();
        part
    }

    fn play(part: &mut Instrument, frames: usize, block: usize) -> Vec<f32> {
        let mut out = vec![0.0; 2 * frames];
        for piece in out.chunks_mut(2 * block) {
            part.render(piece);
        }
        out.chunks(2).map(|f| f[0]).collect()
    }

    /// Level of one frequency in 50 ms from `at`, in dB.
    fn at(x: &[f32], at: usize, hz: f64) -> f64 {
        let (mut re, mut im) = (0.0, 0.0);
        for i in 0..2400 {
            let w = 0.5 - 0.5 * crate::math::cos(2.0 * crate::math::PI * i as f64 / 2400.0);
            let p = 2.0 * crate::math::PI * hz * i as f64 / RATE;
            re += f64::from(x[at + i]) * w * crate::math::cos(p);
            im += f64::from(x[at + i]) * w * crate::math::sin(p);
        }
        crate::math::lin_to_db((re * re + im * im).sqrt() / 2400.0)
    }

    const PHRASE: &str = "[[0, 20000, 52, 100, 0], [12000, 30000, 57, 90, 0], [24000, 36000, 57, 110, 0], [36000, 60000, 64, 80, 0]]";

    #[test]
    fn a_part_renders_the_same_samples_in_any_block_size() {
        for engine in ["modelled", "recorded"] {
            let controls = "[[6000, -1, 0, 0.5], [18000, 74, 0, 90], [30000, 11, 0, 60]]";
            let a = play(&mut open(engine, "{}", PHRASE, controls), 72000, 4096);
            let b = play(&mut open(engine, "{}", PHRASE, controls), 72000, 97);
            assert_eq!(a, b, "{engine}");
            assert!(a.iter().all(|x| x.is_finite() && x.abs() < 1.0), "{engine}");
            assert!(a.iter().any(|x| x.abs() > 0.01), "{engine}");
        }
    }

    #[test]
    fn a_held_note_goes_on_ringing_under_the_next_stroke_and_a_released_one_stops() {
        for engine in ["modelled", "recorded"] {
            let held = play(&mut open(engine, "{}", "[[0, 48000, 52, 100, 0], [12000, 48000, 57, 100, 0]]", "[]"), 30000, 512);
            let let_go = play(&mut open(engine, "{}", "[[0, 12000, 52, 100, 0], [12000, 48000, 57, 100, 0]]", "[]"), 30000, 512);
            let before = at(&held, 9600, 164.814);
            assert!(before - at(&held, 19200, 164.814) < 9.0, "{engine}: {before} {}", at(&held, 19200, 164.814));
            assert!(at(&held, 19200, 164.814) - at(&let_go, 19200, 164.814) > 9.0, "{engine}");
        }
    }

    #[test]
    fn a_pick_on_a_ringing_string_takes_part_of_it_away_and_keeps_the_rest() {
        for engine in ["modelled", "recorded"] {
            let play_at = |touch: f64, notes: &str| {
                let settings = format!(r#"{{"touch": {touch}, "ring": 1.0, "legato": false, "fingering": "channels", "sympathy": 0}}"#);
                let settings = if engine == "recorded" { settings.replace(r#", "sympathy": 0"#, "") } else { settings };
                let mut part = open(engine, &settings, notes, "[]");
                assert!(part.strokes.iter().all(|k| k.string == 1));
                play(&mut part, 24000, 512)
            };
            // What the first stroke still adds after the second one has landed on its string.
            let carried = |touch: f64| {
                let both = play_at(touch, "[[0, 11900, 52, 100, 2], [12000, 48000, 57, 100, 2]]");
                let alone = play_at(touch, "[[12000, 48000, 57, 100, 2]]");
                let sum: f64 = (14400..19200).map(|i| f64::from(both[i] - alone[i]).powi(2)).sum();
                crate::math::lin_to_db((sum / 4800.0).sqrt())
            };
            let (light, heavy) = (carried(0.0), carried(1.0));
            assert!(light > -40.0, "{engine}: {light} dB stays");
            assert!(light - heavy > 6.0, "{engine}: {light} against {heavy} dB");
        }
    }

    #[test]
    fn a_note_after_silence_and_the_end_of_a_part_leave_nothing_behind_and_nothing_jumps() {
        for engine in ["modelled", "recorded"] {
            let x = play(&mut open(engine, r#"{"ring": 0.0}"#, "[[0, 12000, 52, 100, 0], [48000, 60000, 57, 100, 0]]", "[[55000, 120, 0, 0]]"), 144000, 512);
            assert!(x[40000..47999].iter().all(|v| v.abs() < 1e-3), "{engine}");
            assert!(x[120000..].iter().all(|v| *v == 0.0 || v.abs() < 1e-6), "{engine}");
            let step = x.windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0f32, f32::max);
            assert!(step < 0.2, "{engine}: {step}");
        }
    }

    #[test]
    fn all_notes_off_lets_go_of_its_own_channel_only() {
        for engine in ["modelled", "recorded"] {
            let notes = "[[0, 48000, 52, 100, 1], [0, 48000, 57, 100, 2]]";
            let run = |controls: &str| play(&mut open(engine, "{}", notes, controls), 30000, 512);
            let (held, other, off) = (run("[]"), run("[[6000, 123, 5, 0]]"), run("[[6000, 123, 1, 0]]"));
            assert_eq!(held, other, "{engine}");
            assert!(at(&held, 19200, 164.814) - at(&off, 19200, 164.814) > 9.0, "{engine}");
            assert!((at(&held, 19200, 220.0) - at(&off, 19200, 220.0)).abs() < 3.0, "{engine}");
        }
    }

    #[test]
    fn a_long_trill_holds_up_but_never_gets_louder_than_its_pick() {
        const GAP: usize = 3000;
        for (engine, looped) in [("modelled", false), ("recorded", false), ("recorded", true)] {
            let part = |notes: &str| {
                let loops = if looped { r#", "loop_start": 48000, "loop_end": 71999"# } else { "" };
                let regions = if engine == "recorded" { format!(r#", "regions": [{{"center": 57, "lo": 0, "hi": 127{loops}}}]"#) } else { String::new() };
                let mut part = Instrument::new(&format!(r#"{{"engine": "{engine}", "settings": {{}}, "tuning": [40, 45, 50, 55, 59, 64], "quarter": {BEAT}, "notes": {notes}, "controls": []{regions}}}"#)).unwrap();
                if engine == "recorded" {
                    let fade = if looped { 0.0 } else { 0.7 };
                    let long = (0..240000).map(|i| { let t = i as f64 / RATE; (0.4 * crate::math::sin(2.0 * crate::math::PI * 220.0 * t) * crate::math::exp(-fade * t) * (t * 2000.0).min(1.0)) as f32 });
                    part.sample(0, long.collect(), 1).unwrap();
                }
                part
            };
            for hammers in [31, 63] {
                let notes: Vec<String> = (0..=hammers).map(|i| format!("[{}, {}, {}, 100, 0]", i * GAP, i * GAP + GAP + 1500, 57 + 2 * (i % 2))).collect();
                let mut trill = part(&format!("[{}]", notes.join(",")));
                assert_eq!(trill.strokes.iter().filter(|k| k.kind == plan::Kind::Hammer).count(), hammers, "{engine}");
                let out = play(&mut trill, (hammers + 1) * GAP, 512);
                let peak = |x: &[f32]| x.iter().fold(0.0f32, |m, v| m.max(v.abs()));
                assert!(peak(&out[2 * GAP..]) < peak(&out[..2 * GAP]), "{engine} {looped} {hammers}: {} after {}", peak(&out[2 * GAP..]), peak(&out[..2 * GAP]));
            }
            if !looped {
                let later = |x: &[f32]| crate::math::lin_to_db((x[32 * GAP..].iter().map(|&v| f64::from(v).powi(2)).sum::<f64>() / (32 * GAP) as f64).sqrt());
                let notes: Vec<String> = (0..64).map(|i| format!("[{}, {}, {}, 100, 0]", i * GAP, i * GAP + GAP + 1500, 57 + 2 * (i % 2))).collect();
                let trill = later(&play(&mut part(&format!("[{}]", notes.join(","))), 64 * GAP, 512));
                let held = later(&play(&mut part(&format!("[[0, {}, 57, 100, 0]]", 64 * GAP)), 64 * GAP, 512));
                assert!(trill > held + 3.0, "{engine}: trill {trill} against held {held} dB");
            }
        }
    }

    #[test]
    fn playing_a_part_allocates_nothing() {
        for engine in ["modelled", "recorded"] {
            let controls = "[[6000, -1, 0, 0.5], [12000, 64, 0, 127], [18000, 74, 0, 90], [30000, 11, 0, 60], [40000, 64, 0, 0], [50000, 123, 0, 0]]";
            let mut part = open(engine, "{}", PHRASE, controls);
            let mut out = vec![0.0; 2 * 512];
            let before = crate::graph_tests::allocations();
            for _ in 0..150 {
                part.ready().unwrap();
                part.render(&mut out);
            }
            assert_eq!(crate::graph_tests::allocations(), before, "{engine}");
        }
    }

    #[test]
    fn a_wrong_choice_says_what_there_is() {
        let read = |engine: &str, settings: &str| {
            let tuning = Value::Arr(vec![n(40.0)]);
            Settings::read(engine, &crate::json::parse(settings).unwrap(), &tuning).err().unwrap()
        };
        assert!(read("recorded", r#"{"hardness": 0.5}"#).contains("strum_ms"));
        assert!(read("modelled", r#"{"style": "slap"}"#).contains("pick, fingers"));
        assert!(read("modelled", r#"{"mute": 2}"#).contains("0 to 1"));
        assert!(Instrument::new(r#"{"engine": "sampled"}"#).is_err());
    }
}
