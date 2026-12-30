//! Reads the song (`song.json`'s `song` object) into what the core runs. This is
//! the only reader: hosts pass the song as it is, so Live and the export cannot
//! understand it differently. Form: `engine/CONTRACT.md`.

use crate::toolnode::range::Range;
use crate::data::{self, Beat};
use crate::json::Value;
use crate::lane::Curve;
use crate::tool::{Control, Def, Scale, Status, EARLIER};
use crate::tools;

/// Controls every tool has; the core runs them.
pub const STD_BYPASS: Control = Control::switch("bypass", "Bypass", false, "Passes the sound through unchanged, in time.");
pub const STD_MIX: Control = Control::linear("mix", "Mix", "", 0.0, 1.0, 1.0, 0.01, "Blend between the untouched and the processed sound.");
pub const STD_SCOPE: Control = Control::choice("scope", "Applies to", &["stereo", "mid", "side", "left", "right", "attack", "sustain"], 0, "Which part of the sound the tool changes: all, one part of the stereo picture, only the start of each sound, or only the rest.").fixed();
pub const STD_AUTO_LEVEL: Control = Control::switch("auto_level", "Auto level", true, "Keeps the loudness after the tool equal to before it.").fixed();
pub const STD_OUT: Control = Control::linear("out_db", "Output", "dB", -24.0, 24.0, 0.0, 0.1, "Output level after the tool; with auto level off it is the fixed correction.");

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tap {
    /// Before the source's native tools.
    Pre,
    /// After its tools, before its fader.
    Post,
    /// After its fader, pan, mute and solo.
    Fader,
}

#[derive(Clone, Debug, PartialEq)]
pub struct KeySource {
    pub is_return: bool,
    pub name: String,
    pub tap: Tap,
    pub gain_db: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Combine {
    Sum,
    Max,
}

#[derive(Clone, Debug, PartialEq)]
pub struct KeySpec {
    pub sources: Vec<KeySource>,
    pub combine: Combine,
    pub lo_hz: Option<f64>,
    pub hi_hz: Option<f64>,
}

#[derive(Clone, Debug)]
pub struct Item {
    pub id: String,
    pub values: Vec<f64>,
    pub key: Option<KeySpec>,
}

#[derive(Clone)]
pub struct Stage {
    pub def: &'static Def,
    /// The sound revision it plays by: its own, or the song's.
    pub sound: u32,
    pub id: String,
    /// bypass, mix, scope, auto_level, out_db.
    pub std: [f64; 5],
    pub values: Vec<f64>,
    pub groups: Vec<Vec<Item>>,
    pub key: Option<KeySpec>,
    /// Linked group name: every stage with the same name shares one detector.
    pub link: Option<String>,
    /// Name of the registered recording the tool loads.
    pub file: Option<String>,
    /// The notes the tool plays.
    pub notes: Vec<Beat>,
    /// The ranges of frequencies the tool is kept to; none is all of it.
    pub ranges: Vec<Range>,
    /// Hears the same sound as the stage before it, not what that one made.
    pub beside: bool,
    /// (where the value goes, automation curve).
    pub lanes: Vec<(Target, Curve)>,
}

impl Stage {
    /// What stays of a tool taken out during play: bypassed and listening to
    /// nothing, so only its delay is left.
    pub fn taken_out(&self) -> Stage {
        let mut s = self.clone();
        s.std[0] = 1.0;
        s.lanes.clear();
        s.key = None;
        s.link = None;
        s.groups.iter_mut().flatten().for_each(|item| item.key = None);
        s
    }
}

/// A control of one stage.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Target {
    Std(usize),
    Top(usize),
    Item(usize, usize, usize),
}

pub const STD: [&Control; 5] = [&STD_BYPASS, &STD_MIX, &STD_SCOPE, &STD_AUTO_LEVEL, &STD_OUT];

#[derive(Clone)]
pub struct Track {
    pub name: String,
    pub gain_db: f64,
    pub pan: f64,
    pub mute: bool,
    pub solo: bool,
    pub gain_curve: Curve,
    pub pan_curve: Curve,
    /// (return index, level in dB, automation).
    pub sends: Vec<(usize, f64, Curve)>,
    pub stages: Vec<Stage>,
}

#[derive(Clone)]
pub struct Return {
    pub name: String,
    pub gain_db: f64,
    /// Its chain has effects the core cannot run: the host feeds the printed sound.
    pub external: bool,
    pub stages: Vec<Stage>,
}

#[derive(Clone, Default)]
pub struct Master {
    pub gain_db: f64,
    pub stages: Vec<Stage>,
    /// Ceiling of the master's true-peak limiter; `None` when the song has no
    /// limiter, or one the core can't run.
    pub ceiling: Option<f64>,
    pub duck: Option<DuckSpec>,
    /// The song's sound revision.
    pub sound: u32,
    /// The limiter's `low_end` for the ceiling, when the song says; else the sound revision's.
    pub low_end: Option<usize>,
}

/// The master's older side-chain (`master.sidechain`): the key track's follower,
/// scaled by its loudest point in the whole song, lowers the targets after
/// their sends were taken.
#[derive(Clone, Debug, PartialEq)]
pub struct DuckSpec {
    pub key: usize,
    /// (track index, amount).
    pub targets: Vec<(usize, f64)>,
    pub attack_ms: f64,
    pub release_ms: f64,
}

#[derive(Clone)]
pub struct Session {
    pub bar_seconds: f64,
    /// Quarter notes per bar.
    pub quarters: f64,
    /// Length the core reserves room for, so playing allocates nothing.
    pub seconds: f64,
    /// The song plays its whole mix through the core, in Live and in the export.
    pub whole_mix: bool,
    pub tracks: Vec<Track>,
    pub returns: Vec<Return>,
    pub master: Master,
}

impl Session {
    pub fn bar_samples(&self) -> f64 {
        self.bar_seconds * crate::tool::RATE
    }
    /// Samples per quarter note.
    pub fn quarter_samples(&self) -> f64 {
        self.bar_samples() / self.quarters
    }
}

fn number(v: &Value, default: f64, what: &str) -> Result<f64, String> {
    match v {
        Value::Null => Ok(default),
        Value::Num(n) => Ok(*n),
        Value::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
        _ => Err(format!("{what} must be a number")),
    }
}

/// A control value from the song, checked against its range.
pub fn control_value(c: &Control, v: &Value, what: &str) -> Result<f64, String> {
    let x = match (c.scale, v) {
        (Scale::Choice, Value::Str(s)) => c.values.iter().position(|x| x == s).ok_or_else(|| format!("{what} must be one of {}", c.values.join(", ")))? as f64,
        (_, Value::Num(n)) => *n,
        (Scale::Switch, Value::Bool(b)) => if *b { 1.0 } else { 0.0 },
        _ => return Err(format!("{what} must be a number")),
    };
    check_range(c, x, what)?;
    Ok(x)
}

pub fn check_range(c: &Control, x: f64, what: &str) -> Result<(), String> {
    if !(x >= c.min && x <= c.max) {
        return Err(format!("{what} must be between {} and {}{}{}", c.min, c.max, if c.unit.is_empty() { "" } else { " " }, c.unit));
    }
    if matches!(c.scale, Scale::Switch | Scale::Choice) && x != crate::math::floor(x) {
        return Err(format!("{what} must be a whole number"));
    }
    Ok(())
}

/// How long an automated Bypass takes to fade in or out.
const BYPASS_FADE_S: f64 = 0.01;

/// The points of a lane that holds each value until the next point, then moves
/// to the new one over `fade` bars, or at once.
fn held(mut points: Vec<(f64, f64)>, fade: f64) -> Vec<(f64, f64)> {
    points.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut out: Vec<(f64, f64)> = Vec::with_capacity(3 * points.len());
    for (i, &(at, value)) in points.iter().enumerate() {
        match out.last() {
            Some(&(_, was)) if was != value => {
                out.push((at, was));
                let next = points.get(i + 1).map_or(f64::INFINITY, |p| p.0);
                out.push(((at + fade).min(next), value));
            }
            _ => out.push((at, value)),
        }
    }
    out
}

fn points(v: &Value, what: &str) -> Result<Vec<(f64, f64)>, String> {
    let mut out = Vec::new();
    for p in v.arr() {
        match (p.arr().first().and_then(Value::num), p.arr().get(1).and_then(Value::num)) {
            (Some(b), Some(x)) => out.push((b, x)),
            _ => return Err(format!("{what}: every automation point is [bar, value]")),
        }
    }
    Ok(out)
}

fn key_spec(v: &Value, what: &str, tracks: &[String], returns: &[String]) -> Result<Option<KeySpec>, String> {
    if v.is_null() {
        return Ok(None);
    }
    let list: Vec<&Value> = if v.get("from").is_null() { vec![v] } else { v.get("from").arr().iter().collect() };
    let mut sources = Vec::new();
    for s in list {
        let (is_return, name) = match (s.get("track").str(), s.get("return").str()) {
            (Some(t), None) => (false, t),
            (None, Some(r)) => (true, r),
            _ => return Err(format!("{what}: a key source names one track or one return")),
        };
        let known = if is_return { returns } else { tracks };
        if !known.iter().any(|k| k == name) {
            return Err(format!("{what}: there is no {} called '{name}'", if is_return { "return" } else { "track" }));
        }
        let tap = match s.get("tap") {
            Value::Null => Tap::Post,
            Value::Str(t) if t == "pre" => Tap::Pre,
            Value::Str(t) if t == "post" => Tap::Post,
            Value::Str(t) if t == "fader" => Tap::Fader,
            _ => return Err(format!("{what}: tap must be pre, post or fader")),
        };
        let gain_db = number(s.get("gain_db"), 0.0, what)?;
        if !(-60.0..=24.0).contains(&gain_db) {
            return Err(format!("{what}: a key weight must be between -60 and 24 dB"));
        }
        sources.push(KeySource { is_return, name: name.to_string(), tap, gain_db });
    }
    if sources.is_empty() {
        return Ok(None);
    }
    let combine = match v.get("combine") {
        Value::Null => Combine::Max,
        Value::Str(c) if c == "max" => Combine::Max,
        Value::Str(c) if c == "sum" => Combine::Sum,
        _ => return Err(format!("{what}: combine must be max or sum")),
    };
    let band = |name: &str| -> Result<Option<f64>, String> {
        match v.get(name) {
            Value::Null => Ok(None),
            Value::Num(f) if (10.0..=22000.0).contains(f) => Ok(Some(*f)),
            _ => Err(format!("{what}: {name} must be between 10 and 22000 Hz")),
        }
    };
    let (lo_hz, hi_hz) = (band("lo_hz")?, band("hi_hz")?);
    if let (Some(a), Some(b)) = (lo_hz, hi_hz) {
        if a >= b {
            return Err(format!("{what}: lo_hz must be below hi_hz"));
        }
    }
    Ok(Some(KeySpec { sources, combine, lo_hz, hi_hz }))
}

fn notes(v: &Value, what: &str) -> Result<Vec<Beat>, String> {
    if v.arr().len() > data::MOST_NOTES {
        return Err(format!("{what}: at most {} notes", data::MOST_NOTES));
    }
    let mut out = Vec::with_capacity(v.arr().len());
    for note in v.arr() {
        let n = |i: usize| note.arr().get(i).and_then(Value::num);
        match (n(0), n(1), n(2)) {
            (Some(beat), Some(beats), Some(pitch)) if beat.abs() < 1e7 && beats > 0.0 && beats < 1e6 && (0.0..=127.0).contains(&pitch) => {
                out.push(Beat { beat, beats, pitch, velocity: n(3).unwrap_or(100.0).clamp(0.0, 127.0) });
            }
            _ => return Err(format!("{what}: every note is [beat, beats, pitch, velocity]")),
        }
    }
    Ok(out)
}

/// The `sound` of a song or stage.
fn revision(v: &Value, default: u32, where_: &str) -> Result<u32, String> {
    let wanted = number(v, default as f64, "sound")?;
    if wanted > tools::SOUND as f64 {
        return Err(format!("{where_}: sound revision {wanted} is newer than this engine; update pawmusic"));
    }
    if wanted < 1.0 || wanted != wanted as u32 as f64 {
        return Err(format!("{where_}: sound is a whole number from 1 to {}", tools::SOUND));
    }
    Ok(wanted as u32)
}

fn stage(v: &Value, where_: &str, names: (&[String], &[String]), song_sound: u32) -> Result<Stage, String> {
    let kind = v.get("fx").str().unwrap_or("");
    let latest = tools::latest(kind).ok_or_else(|| format!("{where_}: there is no tool called '{kind}'"))?;
    let sound = revision(v.get("sound"), song_sound, where_)?;
    let newest_here = tools::latest_at(kind, sound).map_or(latest.version, |d| d.version);
    let version = number(v.get("v"), newest_here as f64, "v")? as u32;
    let mut def = tools::find(kind, version).ok_or_else(|| {
        if version > latest.version {
            format!("{where_}: {kind} version {version} is newer than this engine; update pawmusic")
        } else {
            format!("{where_}: {kind} has no version {version}")
        }
    })?;
    if def.status == Status::Stub {
        return Err(format!("{where_}: {} is not built yet", def.label));
    }
    // `earlier` chosen: the version before this one plays, and it has no such control.
    let params = v.get("params");
    let mut chosen = None;
    for (key, value) in params.obj() {
        let Some(c) = def.controls.iter().find(|c| c.name == key && c.values.contains(&EARLIER)) else { continue };
        if c.values[control_value(c, value, &format!("{where_} {} {key}", def.label))? as usize] == EARLIER {
            chosen = Some(c.name);
        }
    }
    if chosen.is_some() {
        def = tools::find(kind, def.version - 1).ok_or_else(|| format!("{where_}: {kind} has no version before {}", def.version))?;
    }
    let id = v.get("id").str().filter(|s| !s.is_empty()).ok_or_else(|| format!("{where_}: every paw stage needs an id"))?.to_string();
    let what = format!("{where_} {}", def.label);
    for (key, _) in v.obj() {
        let carried = match def.kind {
            "paw:cabinet" => key == "file",
            "paw:vocoder" | "paw:string_detail" => key == "notes" || key == "notes_from",
            _ => false,
        };
        if !carried && !matches!(key.as_str(), "fx" | "id" | "v" | "sound" | "bypass" | "mix" | "scope" | "auto_level" | "out_db" | "params" | "key" | "link" | "ranges" | "beside") {
            return Err(format!("{what}: unknown field '{key}'"));
        }
    }
    // A tool that listens to another track starts with auto level off, or it would raise the lowered track back up.
    let std_auto = def.auto.level && def.auto.default_on && !listens(v);
    let mut std = [0.0, 1.0, 0.0, if std_auto { 1.0 } else { 0.0 }, 0.0];
    for (i, c) in STD.iter().enumerate() {
        let given = v.get(c.name);
        if given.is_null() {
            continue;
        }
        if (i == 3 || i == 4) && !def.auto.level {
            return Err(format!("{what}: this tool has no {}", c.label));
        }
        std[i] = control_value(c, given, &format!("{what} {}", c.name))?;
    }
    let mut values: Vec<f64> = def.controls.iter().map(|c| c.default).collect();
    let mut groups: Vec<Vec<Item>> = def.groups.iter().map(|_| Vec::new()).collect();
    for (key, value) in params.obj() {
        if chosen == Some(key.as_str()) {
            continue;
        }
        if let Some(i) = def.controls.iter().position(|c| c.name == key) {
            values[i] = control_value(&def.controls[i], value, &format!("{what} {key}"))?;
            continue;
        }
        let Some(g) = def.groups.iter().position(|g| g.name == key) else {
            let mut valid: Vec<&str> = def.controls.iter().map(|c| c.name).collect();
            valid.extend(def.groups.iter().map(|g| g.name));
            return Err(format!("{what}: unknown control '{key}'; valid: {}", valid.join(", ")));
        };
        let group = &def.groups[g];
        if value.arr().len() > group.max {
            return Err(format!("{what}: at most {} {}", group.max, group.label));
        }
        for item in value.arr() {
            let item_id = item.get("id").str().filter(|s| !s.is_empty() && !s.contains('.')).ok_or_else(|| format!("{what}: every item of {key} needs an id"))?.to_string();
            if groups[g].iter().any(|i| i.id == item_id) {
                return Err(format!("{what}: two items of {key} are called '{item_id}'"));
            }
            let mut vals: Vec<f64> = group.controls.iter().map(|c| c.default).collect();
            let mut item_key = None;
            for (name, x) in item.obj() {
                if name == "id" {
                    continue;
                }
                if name == "key" && group.keyed {
                    item_key = key_spec(x, &what, names.0, names.1)?;
                    continue;
                }
                let c = group.controls.iter().position(|c| c.name == name).ok_or_else(|| {
                    format!("{what}: unknown control '{key}.{name}'; valid: {}", group.controls.iter().map(|c| c.name).collect::<Vec<_>>().join(", "))
                })?;
                vals[c] = control_value(&group.controls[c], x, &format!("{what} {key}.{name}"))?;
            }
            groups[g].push(Item { id: item_id, values: vals, key: item_key });
        }
    }
    let key = key_spec(v.get("key"), &what, names.0, names.1)?;
    let link = v.get("link").str().filter(|s| !s.is_empty()).map(str::to_string);
    if (key.is_some() || link.is_some()) && !def.key {
        return Err(format!("{what}: this tool has no key input"));
    }
    let file = v.get("file").str().filter(|s| !s.is_empty()).map(str::to_string);
    if let Some(name) = &file {
        if data::find(name).is_none() {
            return Err(format!("{what}: there is no sound called '{name}'"));
        }
    }
    let notes = notes(v.get("notes"), &what)?;
    let ranges = crate::toolnode::range::read(v.get("ranges"), &what)?;
    let beside = match v.get("beside") {
        Value::Null => false,
        x => x.bool().ok_or_else(|| format!("{what}: beside is true or false"))?,
    };
    Ok(Stage { def, sound, id, std, values, groups, key, link, file, notes, ranges, beside, lanes: Vec::new() })
}

/// Splits a chain: everything up to the last stage that is not native is printed
/// into the sound before the core; the native stages after it run in the core.
pub fn live_start(chain: &[Value]) -> usize {
    chain.iter().rposition(|s| !s.get("fx").str().is_some_and(|f| f.starts_with("paw:"))).map_or(0, |i| i + 1)
}

fn chain(v: &Value, automation: &Value, where_: &str, names: (&[String], &[String]), bar_seconds: f64, sound: u32) -> Result<Vec<Stage>, String> {
    let list = match v {
        Value::Null => &[][..],
        Value::Arr(a) => &a[..],
        // A named preset chain is printed; the core never runs it.
        Value::Str(_) => &[][..],
        _ => return Err(format!("{where_}: a chain is a list of stages")),
    };
    let start = live_start(list);
    for s in &list[..start] {
        if s.get("fx").str().is_some_and(|f| f.starts_with("paw:")) && (!s.get("key").is_null() || !s.get("link").is_null()) {
            return Err(format!("{where_}: a tool before a plug-in is printed, so it can't listen to other tracks. Move it after the plug-in."));
        }
    }
    let mut stages = Vec::new();
    for s in &list[start..] {
        let st = stage(s, where_, names, sound)?;
        if stages.iter().any(|x: &Stage| x.id == st.id) {
            return Err(format!("{where_}: two tools have the id '{}'", st.id));
        }
        if st.beside && stages.is_empty() {
            return Err(format!("{where_}: '{}' is set beside the tool before it, and there is no built-in tool there", st.id));
        }
        stages.push(st);
    }
    for lane in automation.arr() {
        let index = match (lane.get("tool").str(), lane.get("stage").num()) {
            (Some(tool), _) => stages.iter().position(|s| s.id == tool),
            (None, Some(n)) if n >= start as f64 => Some(n as usize - start).filter(|&i| i < stages.len()),
            _ => None,
        };
        // Lanes of printed and non-native stages belong to the host.
        let Some(index) = index else { continue };
        let st = &mut stages[index];
        let param = lane.get("param").str().unwrap_or("");
        let what = format!("{where_} {} automation '{param}'", st.def.label);
        let (target, control) = resolve(st, param).ok_or_else(|| format!("{what}: there is no such control"))?;
        if !control.automatable {
            return Err(format!("{what}: this control can't be automated"));
        }
        let mut pts = points(lane.get("points"), &what)?;
        for &(_, x) in &pts {
            check_range(control, x, &what)?;
        }
        // From sound revision 2 a switch or a choice changes at its point
        // instead of passing through everything between two points.
        if st.sound >= 2 && matches!(control.scale, Scale::Switch | Scale::Choice) {
            let fade = if target == Target::Std(0) { BYPASS_FADE_S / bar_seconds } else { 0.0 };
            pts = held(pts, fade);
        }
        if pts.is_empty() {
            continue;
        }
        if st.lanes.iter().any(|(t, _)| *t == target) {
            return Err(format!("{what}: two lanes move the same control"));
        }
        st.lanes.push((target, Curve::new(pts, bar_seconds)));
    }
    Ok(stages)
}

/// Whether a stage hears another track: a key, a linked group or a keyed item.
fn listens(stage: &Value) -> bool {
    !stage.get("key").is_null() || !stage.get("link").is_null() || stage.get("params").obj().iter().any(|(_, v)| v.arr().iter().any(|i| !i.get("key").is_null()))
}

/// The whole mix runs in the core when a return or the master has a built-in
/// tool, a built-in tool listens to another track, or the song asks for it
/// (`master.mix` is `"core"`). A master chain with a plug-in stays on the older
/// path, which the core can't run.
fn uses_whole_mix(song: &Value) -> bool {
    let native = |s: &Value| s.get("fx").str().is_some_and(|f| f.starts_with("paw:"));
    let master = song.get("master");
    let chain = master.get("fx");
    let playable = match chain {
        Value::Null => true,
        Value::Arr(a) => a.iter().all(native),
        _ => false,
    };
    playable
        && (master.get("mix").str() == Some("core")
            || chain.arr().iter().any(native)
            || song.get("returns").obj().iter().any(|(_, r)| r.get("chain").arr().iter().any(native))
            || song.get("tracks").obj().iter().any(|(_, t)| t.get("fx").arr().iter().any(|s| native(s) && listens(s))))
}

/// Finds a control by its automation name: `threshold_db`, `mix`, `bands.b1.db`.
pub fn resolve(stage: &Stage, param: &str) -> Option<(Target, &'static Control)> {
    let def = stage.def;
    if let Some(i) = def.controls.iter().position(|c| c.name == param) {
        return Some((Target::Top(i), &def.controls[i]));
    }
    if let Some(i) = STD.iter().position(|c| c.name == param) {
        if (i < 3) || def.auto.level {
            return Some((Target::Std(i), STD[i]));
        }
        return None;
    }
    let mut parts = param.splitn(3, '.');
    let (g, id, name) = (parts.next()?, parts.next()?, parts.next()?);
    let gi = def.groups.iter().position(|x| x.name == g)?;
    let item = stage.groups[gi].iter().position(|x| x.id == id)?;
    let c = def.groups[gi].controls.iter().position(|c| c.name == name)?;
    Some((Target::Item(gi, item, c), &def.groups[gi].controls[c]))
}

pub fn read(song: &Value) -> Result<Session, String> {
    let sound = revision(song.get("sound"), 1, "Song")?;
    let bpm = number(song.get("bpm"), 120.0, "bpm")?;
    if !(20.0..=999.0).contains(&bpm) {
        return Err("bpm must be between 20 and 999".into());
    }
    let ts = song.get("time_signature").arr();
    let num = ts.first().and_then(Value::num).unwrap_or(4.0);
    let den = ts.get(1).and_then(Value::num).unwrap_or(4.0);
    // `bar_seconds` lets a host that knows the bar length pass it exactly.
    let bar_seconds = number(song.get("bar_seconds"), num * (4.0 / den) * (60.0 / bpm), "bar_seconds")?;
    let track_names: Vec<String> = song.get("tracks").obj().iter().map(|(k, _)| k.clone()).collect();
    let return_names: Vec<String> = song.get("returns").obj().iter().map(|(k, _)| k.clone()).collect();
    let names = (&track_names[..], &return_names[..]);
    let mut tracks = Vec::new();
    for (name, t) in song.get("tracks").obj() {
        let auto = t.get("automation");
        let curve = |v: &Value, what: &str| -> Result<Curve, String> { Ok(Curve::new(points(v, what)?, bar_seconds)) };
        let mut sends: Vec<(usize, f64, Curve)> = Vec::new();
        for (bus, db) in t.get("sends").obj() {
            let r = return_names.iter().position(|x| x == bus).ok_or_else(|| format!("Track '{name}' sends to unknown return '{bus}'"))?;
            sends.push((r, number(db, 0.0, "send")?, Curve::default()));
        }
        for (bus, pts) in auto.get("sends").obj() {
            if pts.arr().is_empty() {
                continue;
            }
            let r = return_names.iter().position(|x| x == bus).ok_or_else(|| format!("Track '{name}' sends to unknown return '{bus}'"))?;
            let c = curve(pts, name)?;
            match sends.iter_mut().find(|s| s.0 == r) {
                Some(s) => s.2 = c,
                None => sends.push((r, 0.0, c)),
            }
        }
        tracks.push(Track {
            name: name.clone(),
            gain_db: number(t.get("gain_db"), 0.0, "gain_db")?,
            pan: number(t.get("pan"), 0.0, "pan")?.clamp(-1.0, 1.0),
            mute: t.get("mute").bool().unwrap_or(false),
            solo: t.get("solo").bool().unwrap_or(false),
            gain_curve: curve(auto.get("gain_db"), name)?,
            pan_curve: curve(auto.get("pan"), name)?,
            sends,
            stages: chain(t.get("fx"), auto.get("fx"), &format!("Track '{name}'"), names, bar_seconds, sound)?,
        });
    }
    let mut returns = Vec::new();
    for (name, r) in song.get("returns").obj() {
        let chain_v = r.get("chain");
        let external = match chain_v {
            Value::Str(_) => true,
            v => live_start(v.arr()) > 0,
        };
        let stages = if external { Vec::new() } else { chain(chain_v, r.get("automation").get("fx"), &format!("Return '{name}'"), names, bar_seconds, sound)? };
        returns.push(Return { name: name.clone(), gain_db: number(r.get("gain_db"), 0.0, "gain_db")?, external, stages });
    }
    let m = song.get("master");
    let master_fx = m.get("fx");
    let limiter = m.get("limiter").str().unwrap_or("maximizer");
    let ceiling = match m.get("ceiling_db") {
        Value::Num(c) if limiter == "true_peak" => Some(c.clamp(-24.0, 0.0)),
        _ => None,
    };
    let low_end = match m.get("low_end") {
        Value::Null => None,
        way => {
            let ceiling = &tools::limit::master::CEILING_4;
            let c = ceiling.controls.iter().find(|c| c.name == "low_end").expect("the limiter says how it treats low notes");
            Some(control_value(c, way, "Master low_end")? as usize)
        }
    };
    let sc = m.get("sidechain");
    let index = |name: &str| track_names.iter().position(|x| x == name);
    let duck = match sc.get("key_track").str().and_then(index) {
        Some(key) => {
            let mut targets = Vec::new();
            for (name, amount) in sc.get("targets").obj() {
                if let Some(t) = index(name) {
                    targets.push((t, number(amount, 0.0, "side-chain amount")?));
                }
            }
            Some(DuckSpec { key, targets, attack_ms: number(sc.get("attack_ms"), 5.0, "attack_ms")?, release_ms: number(sc.get("release_ms"), 120.0, "release_ms")? })
        }
        None => None,
    };
    let master = Master {
        gain_db: number(m.get("gain_db"), 0.0, "gain_db")?,
        stages: chain(master_fx, m.get("automation").get("fx"), "Master", names, bar_seconds, sound)?,
        ceiling,
        duck,
        sound,
        low_end,
    };
    let whole_mix = uses_whole_mix(song);
    let bars = number(song.get("bars"), 0.0, "bars")?;
    // The song and a margin for its tail, at least ten minutes and at most an hour.
    let seconds = (bars * bar_seconds + 60.0).clamp(600.0, 3600.0);
    let quarters = num * (4.0 / den);
    Ok(Session { bar_seconds, quarters, seconds, whole_mix, tracks, returns, master })
}
