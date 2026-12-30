//! Repairs on a whole recording: the steps a clip keeps and the finders behind
//! "find problems". Nothing here runs while the song plays. A host reads the
//! recording, the core writes a repaired copy, and Live plays that printed copy,
//! so what is heard is what is exported. The recording is never changed, and
//! what a repair removes is the recording minus the copy.
//!
//! Audio is interleaved stereo at 48 kHz. Times in results are seconds.

pub mod abi;
pub mod ar;
pub mod bleed;
pub mod clicks;
pub mod declip;
pub mod denoise;
pub mod guitar;
pub mod hum;
pub mod paint;
pub mod spectrum;

use crate::json::{self, n, obj, s, Value};
use crate::tool::{Control, Scale};

pub const RATE: f64 = 48000.0;

/// One fault: samples `[a, b)`, how strong, and which channels (bit 0 left, bit 1 right).
#[derive(Clone, Copy, Debug)]
pub struct Mark {
    pub a: usize,
    pub b: usize,
    pub strength: f64,
    pub channels: u8,
}

/// The two channels of a recording, bad numbers replaced by silence.
pub struct Audio {
    pub ch: [Vec<f32>; 2],
    /// Both channels hold the same samples, so one is worked on and copied.
    pub mono: bool,
    /// The other track, for the repairs that take one.
    pub reference: Option<Box<Audio>>,
}

impl Audio {
    pub fn from_interleaved(x: &[f32]) -> Audio {
        let clean = |v: f32| if v.is_finite() { v } else { 0.0 };
        let left: Vec<f32> = x.chunks_exact(2).map(|f| clean(f[0])).collect();
        let right: Vec<f32> = x.chunks_exact(2).map(|f| clean(f[1])).collect();
        let mono = left.iter().zip(&right).all(|(a, b)| a.to_bits() == b.to_bits());
        Audio { ch: [left, right], mono, reference: None }
    }
    pub fn frames(&self) -> usize {
        self.ch[0].len()
    }
    /// The channels to work on: both, or only the left of a mono recording.
    pub fn work(&self) -> usize {
        if self.mono { 1 } else { 2 }
    }
    pub fn interleaved(&self) -> Vec<f32> {
        let mut out = Vec::with_capacity(self.frames() * 2);
        for i in 0..self.frames() {
            out.push(self.ch[0][i]);
            out.push(self.ch[if self.mono { 0 } else { 1 }][i]);
        }
        out
    }
}

/// What a finder or a run says besides audio.
#[derive(Default)]
pub struct Report {
    pub marks: Vec<Mark>,
    pub info: Vec<(&'static str, Value)>,
}

impl Report {
    pub fn text(&self) -> String {
        let marks = self
            .marks
            .iter()
            .map(|m| {
                obj(vec![
                    ("at", n(m.a as f64 / RATE)),
                    ("end", n(m.b as f64 / RATE)),
                    ("strength", n((m.strength * 1000.0).round() / 1000.0)),
                    ("channels", s(match m.channels { 1 => "left", 2 => "right", _ => "both" })),
                ])
            })
            .collect();
        let mut items = vec![("marks", Value::Arr(marks))];
        items.push(("info", obj(self.info.clone())));
        text_of(&obj(items))
    }
}

/// Settings of one step, checked against the tool's controls.
pub struct Params<'a> {
    value: &'a Value,
    controls: &'static [Control],
}

impl<'a> Params<'a> {
    /// Refuses a name the tool does not have and a value outside its range.
    pub fn new(tool: &str, value: &'a Value, controls: &'static [Control], extra: &[&str]) -> Result<Params<'a>, String> {
        for (key, v) in value.obj() {
            if extra.contains(&key.as_str()) {
                continue;
            }
            let Some(c) = controls.iter().find(|c| c.name == key) else {
                let mut names: Vec<&str> = controls.iter().map(|c| c.name).collect();
                names.extend_from_slice(extra);
                return Err(format!("Repair '{tool}' has no setting '{key}'. It has: {}.", names.join(", ")));
            };
            match c.scale {
                Scale::Choice => {
                    if !v.str().is_some_and(|x| c.values.contains(&x)) {
                        return Err(format!("'{key}' of repair '{tool}' is one of {}.", c.values.join(", ")));
                    }
                }
                Scale::Switch => {
                    if v.bool().is_none() {
                        return Err(format!("'{key}' of repair '{tool}' is true or false."));
                    }
                }
                _ => {
                    if !v.num().is_some_and(|x| x.is_finite() && x >= c.min && x <= c.max) {
                        return Err(format!("'{key}' of repair '{tool}' is a number from {} to {}.", c.min, c.max));
                    }
                }
            }
        }
        Ok(Params { value, controls })
    }
    fn control(&self, name: &str) -> &Control {
        self.controls.iter().find(|c| c.name == name).expect("a control of this tool")
    }
    pub fn num(&self, name: &str) -> f64 {
        self.value.get(name).num().unwrap_or(self.control(name).default)
    }
    pub fn on(&self, name: &str) -> bool {
        self.value.get(name).bool().unwrap_or(self.control(name).default != 0.0)
    }
    pub fn choice(&self, name: &str) -> &str {
        let c = self.control(name);
        self.value.get(name).str().unwrap_or(c.values[c.default as usize])
    }
    pub fn get(&self, name: &str) -> &'a Value {
        self.value.get(name)
    }
    fn spans(&self, name: &str) -> Result<Vec<(usize, usize)>, String> {
        let mut out = Vec::new();
        for item in self.value.get(name).arr() {
            let pair = item.arr();
            match (pair.first().and_then(Value::num), pair.get(1).and_then(Value::num)) {
                (Some(a), Some(b)) if a.is_finite() && b.is_finite() && a >= 0.0 && b >= a => {
                    out.push(((a * RATE) as usize, (b * RATE) as usize));
                }
                _ => return Err(format!("'{name}' is a list of [from, to] pairs in seconds.")),
            }
        }
        Ok(out)
    }
    /// Which faults to act on: those the person didn't drop (`skip`) and, when
    /// `only` is given, those inside it.
    pub fn chosen(&self) -> Result<impl Fn(usize, usize) -> bool, String> {
        let (skip, only) = (self.spans("skip")?, self.spans("only")?);
        let touches = |list: &[(usize, usize)], a: usize, b: usize| list.iter().any(|&(from, to)| a <= to && b > from);
        Ok(move |a: usize, b: usize| !touches(&skip, a, b) && (only.is_empty() || touches(&only, a, b)))
    }
}

/// One repair tool as hosts and agents see it.
pub struct Repair {
    pub kind: &'static str,
    pub label: &'static str,
    pub help: &'static str,
    pub controls: &'static [Control],
    /// Settings that are lists, beside the controls.
    pub lists: &'static [&'static str],
    /// Needs a second recording (the leaking or reference track).
    pub reference: bool,
    pub find: fn(&Audio, &Params) -> Result<Report, String>,
    pub run: fn(&mut Audio, &Params) -> Result<Report, String>,
}

pub const ALL: &[Repair] = &[clicks::REPAIR, hum::REPAIR, declip::REPAIR, denoise::REPAIR, paint::REPAIR, guitar::REPAIR, bleed::REPAIR];

pub fn lookup(kind: &str) -> Result<&'static Repair, String> {
    ALL.iter()
        .find(|r| r.kind == kind)
        .ok_or_else(|| format!("Unknown repair '{kind}'. Known: {}.", ALL.iter().map(|r| r.kind).collect::<Vec<_>>().join(", ")))
}

fn text_of(v: &Value) -> String {
    let mut out = String::new();
    json::write(v, &mut out);
    out
}

/// The repair table for hosts.
pub fn describe() -> String {
    let tools = ALL
        .iter()
        .map(|r| {
            let controls = r
                .controls
                .iter()
                .map(|c| {
                    let mut items = vec![("name", s(c.name)), ("label", s(c.label)), ("help", s(c.help))];
                    match c.scale {
                        Scale::Choice => {
                            items.push(("values", Value::Arr(c.values.iter().map(|v| s(v)).collect())));
                            items.push(("default", s(c.values[c.default as usize])));
                        }
                        Scale::Switch => items.push(("default", Value::Bool(c.default != 0.0))),
                        _ => {
                            items.extend([("unit", s(c.unit)), ("min", n(c.min)), ("max", n(c.max)), ("default", n(c.default))]);
                        }
                    }
                    obj(items)
                })
                .collect();
            obj(vec![
                ("tool", s(r.kind)),
                ("label", s(r.label)),
                ("help", s(r.help)),
                ("reference", Value::Bool(r.reference)),
                ("lists", Value::Arr(r.lists.iter().map(|x| s(x)).collect())),
                ("controls", Value::Arr(controls)),
            ])
        })
        .collect();
    text_of(&Value::Arr(tools))
}
