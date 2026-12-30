//! Clip editing for the hosts. The core reads the clip as the song holds it, so
//! Python and Live can't understand it differently. Times in the song are
//! seconds of the recording; `from_s` says where the trimmed piece begins.

use crate::clipmix::{self, Envelope, Shape};
use crate::json::{self, n, obj, Value};
use crate::math::round;
use crate::pitch::{self, Analysis, HOP, RATE};
use crate::stretch::{self, Harmony, Line, NoteEdit, Tune, Voice};
use crate::warp::{self, kind, Heard, Map, Method, Pair, Plan};

static mut TEXT: Vec<u8> = Vec::new();

#[allow(static_mut_refs)]
fn say(text: String) {
    // The core is single threaded: every instance has its own memory.
    unsafe { TEXT = text.into_bytes() }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn paw_clip_text() -> *const u8 {
    unsafe { TEXT.as_ptr() }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn paw_clip_text_len() -> usize {
    unsafe { TEXT.len() }
}

/// The last piece analysed: an edit prints the same recording again and again.
static mut HEARD: Option<(u64, usize, Analysis)> = None;

/// The same for the chord, mix and drum methods.
static mut WARPED: Option<(u64, usize, Heard)> = None;

#[allow(static_mut_refs)]
fn warped(audio: &[f32]) -> &'static mut Heard {
    let key = fingerprint(audio);
    // The core is single threaded: every instance has its own memory.
    unsafe {
        if !matches!(&WARPED, Some((k, n, _)) if *k == key && *n == audio.len()) {
            WARPED = Some((key, audio.len(), Heard::default()));
        }
        &mut WARPED.as_mut().unwrap().2
    }
}

/// From this sound revision on, a clip's length and pitch are made by the method
/// that suits its recording (engine/CONTRACT.md, "Sound revisions").
const CLIP_SOUND: f64 = 3.0;

/// The methods by the names a clip holds. `None` is the one for a single voice.
pub const METHODS: [(&str, Option<Method>); 5] = [
    ("chords", Some(Method::Split)),
    ("smooth", Some(Method::Smooth)),
    ("waveform", Some(Method::Crisp)),
    ("drums", Some(Method::Drums)),
    ("voice", None),
];

fn modern(clip: &Value) -> Result<bool, String> {
    Ok(number(clip.get("sound"), "sound revision", 1.0, 1.0, crate::tools::SOUND as f64)? >= CLIP_SOUND)
}

fn named(clip: &Value, key: &str) -> Result<Option<(&'static str, Option<Method>)>, String> {
    let value = clip.get(key);
    if value.is_null() || value.str() == Some("auto") {
        return Ok(None);
    }
    let name = value.str().unwrap_or("");
    METHODS.iter().find(|m| m.0 == name).copied().map(Some).ok_or_else(|| {
        format!("Unknown clip {key} '{name}'. Known: auto, {}.", METHODS.iter().map(|m| m.0).collect::<Vec<_>>().join(", "))
    })
}

/// Whether the clip asks for something only the one-voice method does.
fn voice_only(voice: &Voice) -> bool {
    let t = &voice.tune;
    !voice.harmonies.is_empty()
        || t.amount != 0.0
        || t.vibrato != 1.0
        || t.drift != 1.0
        || t.formant != 0.0
        || voice.notes.iter().any(|n| {
            n.to.is_some() || n.amount.unwrap_or(0.0) != 0.0 || n.vibrato.unwrap_or(1.0) != 1.0 || n.drift.unwrap_or(1.0) != 1.0 || n.formant.unwrap_or(0.0) != 0.0
        })
}

/// The method a clip on a new revision is made by: what was chosen for it, else
/// the one voice where only that does the edit, else what was heard when it was
/// first edited, else what the recording sounds like now.
fn method_of(clip: &Value, voice: Option<&Voice>, audio: &[f32]) -> Result<(&'static str, Option<Method>), String> {
    let only = voice.is_some_and(voice_only);
    if let Some(chosen) = named(clip, "method")? {
        if chosen.1.is_some() && only {
            return Err("Tuning, note changes, formants and harmonies need the method 'voice'.".into());
        }
        return Ok(chosen);
    }
    if only {
        return Ok(("voice", None));
    }
    if let Some(heard) = named(clip, "heard")? {
        return Ok(heard);
    }
    let name = kind::hear(audio);
    Ok(METHODS.iter().find(|m| m.0 == name).copied().unwrap_or(METHODS[0]))
}

/// The beat lock of a spec: (voiced sample, final sample) in rising order.
fn lock_of(spec: &Value) -> Vec<(f64, f64)> {
    spec.get("lock").arr().iter().filter_map(|p| Some((p.arr().first()?.num()?, p.arr().get(1)?.num()?))).collect()
}

/// Output samples against source samples: the clip's own timing, then beat lock.
fn timeline(voice: &Voice, lock: &[(f64, f64)], frames: usize) -> Map {
    let time = voice.time(frames);
    let own = Map::new(time.points().iter().map(|&(s, o)| (o, s)).collect());
    if lock.len() < 2 {
        return own;
    }
    let beat = Map::new(lock.to_vec());
    let mut voiced: Vec<f64> = own.points().iter().map(|p| p.0).chain(lock.iter().map(|p| p.0)).collect();
    voiced.sort_by(f64::total_cmp);
    voiced.dedup_by(|a, b| (*a - *b).abs() < 0.5);
    Map::new(voiced.iter().map(|&v| (beat.at(v), own.at(v))).collect())
}

fn plan_of(method: Method, voice: &Voice, lock: &[(f64, f64)], frames: usize) -> Plan {
    let map = timeline(voice, lock, frames);
    let t = voice.tune.transpose;
    let line = &voice.pitch_line;
    let mut pitch: Vec<(f64, f64)> = Vec::new();
    if !line.is_empty() {
        // A trim leaves points outside the piece: the line's value at each end stands for them.
        let end = frames as f64;
        let ends = |s: f64| (s, stretch::along(line, s, 0.0));
        let inside = line.iter().copied().filter(|p| p.0 > 0.0 && p.0 < end);
        pitch.extend(core::iter::once(ends(0.0)).chain(inside).chain([ends(end)]).map(|(s, v)| (map.inverse(s), t + v)));
    }
    if pitch.is_empty() && t != 0.0 {
        pitch.push((0.0, t));
    }
    Plan { method, map, pitch }
}

/// Frames the clip gives for a piece of `frames`, or 0 when it leaves the
/// recording as it is.
fn frames_of_spec(spec: &Value, frames: usize) -> Result<usize, String> {
    let from_s = number(spec.get("from_s"), "start", 0.0, 0.0, 1e6)?;
    let clip = spec.get("clip");
    let voice = voice_of(clip, from_s)?;
    let lock = if modern(clip)? { lock_of(spec) } else { Vec::new() };
    Ok(match voice {
        Some(voice) if lock.len() < 2 => stretch::out_frames(frames, &voice),
        None if lock.len() < 2 => 0,
        voice => timeline(&voice.unwrap_or_default(), &lock, frames).length(),
    })
}

/// Makes output samples `first..first + out.len() / 2` of the clip.
fn make(spec: &Value, audio: &[f32], first: usize, out: &mut [f32]) -> Result<(), String> {
    let from_s = number(spec.get("from_s"), "start", 0.0, 0.0, 1e6)?;
    let clip = spec.get("clip");
    let voice = voice_of(clip, from_s)?;
    let frames = audio.len() / 2;
    let total = frames_of_spec(spec, frames)?;
    let count = out.len() / 2;
    if total == 0 {
        return Err("This clip has nothing to sing differently.".into());
    }
    if first + count > total {
        return Err("The output has the wrong length.".into());
    }
    if audio.iter().any(|x| !x.is_finite()) {
        return Err("The recording holds a bad number.".into());
    }
    if modern(clip)? {
        let (_, method) = method_of(clip, voice.as_ref(), audio)?;
        if let Some(method) = method {
            let pair: Pair = [audio.iter().step_by(2).copied().collect(), audio.iter().skip(1).step_by(2).copied().collect()];
            let plan = plan_of(method, &voice.unwrap_or_default(), &lock_of(spec), frames);
            let made = warp::render(&pair, warped(audio), &plan, first, first + count);
            for i in 0..count {
                out[2 * i] = made[0].get(i).copied().unwrap_or(0.0);
                out[2 * i + 1] = made[1].get(i).copied().unwrap_or(0.0);
            }
            return Ok(());
        }
        if lock_of(spec).len() > 1 {
            return Err("The one-voice method takes its beat lock after it has sung.".into());
        }
    }
    let Some(voice) = voice else { return Err("This clip has nothing to sing differently.".into()) };
    let mono: Vec<f32> = audio.chunks(2).map(|c| 0.5 * (c[0] + c[1])).collect();
    let sung = stretch::render_window(audio, analysed(&mono), &voice, (first, first + count));
    out.copy_from_slice(&sung[2 * first..2 * (first + count)]);
    Ok(())
}

/// The method the clip is made by, as `{"method": "...", "revised": bool}` in the
/// text. `revised` is false for a clip that keeps the sound it had before there
/// was a choice: it is made by the one voice whatever it holds.
///
/// # Safety
/// `spec` names UTF-8 in core memory: `{"clip": {...}, "from_s": 0}`; `audio`
/// holds `frames` interleaved stereo frames.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_method(spec: *const u8, len: usize, audio: *const f32, frames: usize) -> u32 {
    let result = parsed(spec, len).and_then(|v| {
        let from_s = number(v.get("from_s"), "start", 0.0, 0.0, 1e6)?;
        let clip = v.get("clip");
        let voice = voice_of(clip, from_s)?;
        let revised = modern(clip)?;
        let name = if revised { method_of(clip, voice.as_ref(), core::slice::from_raw_parts(audio, frames * 2))?.0 } else { "voice" };
        say(json::text(&obj(vec![("method", Value::Str(name.to_string())), ("revised", Value::Bool(revised))])));
        Ok(())
    });
    match result {
        Ok(()) => 0,
        Err(reason) => {
            say(reason);
            1
        }
    }
}

/// Makes `count` frames of the clip's sound from frame `first` into `out`: the
/// same samples `paw_clip_voice` puts there. Returns 0, or 1 with the reason.
///
/// # Safety
/// `audio` holds `frames` and `out` holds `count` interleaved stereo frames.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_voice_range(spec: *const u8, len: usize, audio: *const f32, frames: usize, first: usize, out: *mut f32, count: usize) -> u32 {
    done(parsed(spec, len).and_then(|v| make(&v, core::slice::from_raw_parts(audio, frames * 2), first, core::slice::from_raw_parts_mut(out, count * 2))))
}

/// FNV-1a over the samples' bits.
fn fingerprint(x: &[f32]) -> u64 {
    x.iter().fold(0xcbf2_9ce4_8422_2325, |h, v| (h ^ v.to_bits() as u64).wrapping_mul(0x100_0000_01b3))
}

#[allow(static_mut_refs)]
fn analysed(mono: &[f32]) -> &'static Analysis {
    let key = fingerprint(mono);
    // The core is single threaded: every instance has its own memory.
    unsafe {
        if !matches!(&HEARD, Some((k, n, _)) if *k == key && *n == mono.len()) {
            HEARD = Some((key, mono.len(), pitch::analyze(mono)));
        }
        &HEARD.as_ref().unwrap().2
    }
}

fn sample(seconds: f64) -> f64 {
    round(seconds * RATE)
}

fn number(v: &Value, what: &str, default: f64, lo: f64, hi: f64) -> Result<f64, String> {
    if v.is_null() {
        return Ok(default);
    }
    match v.num() {
        Some(x) if x.is_finite() && x >= lo && x <= hi => Ok(x),
        _ => Err(format!("Clip {what} must be a number from {lo} to {hi}.")),
    }
}

fn optional(v: &Value, what: &str, lo: f64, hi: f64) -> Result<Option<f64>, String> {
    if v.is_null() { Ok(None) } else { number(v, what, 0.0, lo, hi).map(Some) }
}

const SCALES: [(&str, &[u8]); 9] = [
    ("chromatic", &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    ("major", &[0, 2, 4, 5, 7, 9, 11]),
    ("minor", &[0, 2, 3, 5, 7, 8, 10]),
    ("harmonic_minor", &[0, 2, 3, 5, 7, 8, 11]),
    ("melodic_minor", &[0, 2, 3, 5, 7, 9, 11]),
    ("dorian", &[0, 2, 3, 5, 7, 9, 10]),
    ("mixolydian", &[0, 2, 4, 5, 7, 9, 10]),
    ("major_pentatonic", &[0, 2, 4, 7, 9]),
    ("minor_pentatonic", &[0, 3, 5, 7, 10]),
];
const KEYS: [&str; 12] = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

fn scale_mask(tune: &Value) -> Result<u16, String> {
    let name = tune.get("scale");
    if name.is_null() {
        return Ok(0);
    }
    let name = name.str().unwrap_or("");
    let steps = SCALES.iter().find(|s| s.0 == name).ok_or_else(|| {
        format!("Unknown scale '{name}'. Known: {}.", SCALES.iter().map(|s| s.0).collect::<Vec<_>>().join(", "))
    })?;
    let key = tune.get("key").str().unwrap_or("C");
    let root = KEYS.iter().position(|k| *k == key).ok_or_else(|| format!("Unknown key '{key}'. Known: {}.", KEYS.join(", ")))?;
    Ok(steps.1.iter().fold(0u16, |m, &s| m | 1 << ((s as usize + root) % 12)))
}

/// The voice part of a clip, with times turned into samples of the trimmed piece.
/// None when the clip leaves the recording as it is.
pub fn voice_of(clip: &Value, from_s: f64) -> Result<Option<Voice>, String> {
    let at = |v: &Value, what: &str| -> Result<f64, String> {
        Ok(sample(number(v, what, f64::NAN, -1e6, 1e6).and_then(|x| if x.is_nan() { Err(format!("Clip {what} is missing.")) } else { Ok(x) })? - from_s))
    };
    let t = clip.get("tune");
    let d = Tune::default();
    let tune = Tune {
        amount: number(t.get("amount"), "correction amount", d.amount, 0.0, 1.0)?,
        speed_ms: number(t.get("speed_ms"), "correction speed", d.speed_ms, 0.0, 1000.0)?,
        vibrato: number(t.get("vibrato"), "vibrato", d.vibrato, 0.0, 2.0)?,
        drift: number(t.get("drift"), "drift", d.drift, 0.0, 2.0)?,
        transpose: number(t.get("transpose"), "transpose", d.transpose, -24.0, 24.0)?,
        formant: number(t.get("formant"), "formant", d.formant, -12.0, 12.0)?,
        scale: scale_mask(t)?,
    };
    let mut notes = Vec::new();
    for item in clip.get("notes").arr() {
        let a = at(item.get("a"), "note start")?;
        let b = at(item.get("b"), "note end")?;
        let start = item.get("start");
        let end = item.get("end");
        notes.push(NoteEdit {
            a,
            b,
            pitch: number(item.get("pitch"), "note pitch", f64::NAN, 0.0, 127.0).and_then(|p| if p.is_nan() { Err("Clip note pitch is missing.".into()) } else { Ok(p) })?,
            to: optional(item.get("to"), "note target", 0.0, 127.0)?,
            amount: optional(item.get("amount"), "note correction amount", 0.0, 1.0)?,
            speed_ms: optional(item.get("speed_ms"), "note correction speed", 0.0, 1000.0)?,
            vibrato: optional(item.get("vibrato"), "note vibrato", 0.0, 2.0)?,
            drift: optional(item.get("drift"), "note drift", 0.0, 2.0)?,
            formant: optional(item.get("formant"), "note formant", -12.0, 12.0)?,
            new_a: if start.is_null() { None } else { Some(at(start, "note start")?) },
            new_b: if end.is_null() { None } else { Some(at(end, "note end")?) },
        });
    }
    notes.sort_by(|x, y| x.a.total_cmp(&y.a));
    let drawn = |key: &str, what: &str, lo: f64, hi: f64| -> Result<Vec<(f64, f64)>, String> {
        let mut points = Vec::new();
        for point in clip.get(key).arr() {
            let [t, v] = point.arr() else { return Err(format!("Each point of a {what} is [seconds, value].")) };
            points.push((at(t, what)?, optional(v, what, lo, hi)?.ok_or_else(|| format!("Clip {what} is missing a value."))?));
        }
        if points.len() > 2000 {
            return Err(format!("A {what} holds up to 2000 points."));
        }
        points.sort_by(|a, b| a.0.total_cmp(&b.0));
        Ok(points)
    };
    let pitch_line = drawn("pitch_line", "pitch line", -24.0, 24.0)?;
    let stretch_line = drawn("stretch_line", "stretch line", 0.5, 2.0)?;
    let mut harmonies = Vec::new();
    for h in clip.get("harmonies").arr() {
        if h.get("mute").bool() == Some(true) {
            continue;
        }
        let d = Harmony::default();
        let line = if h.get("notes").is_null() {
            Line::Steps(number(h.get("steps"), "harmony interval", 2.0, -14.0, 14.0)? as i32)
        } else {
            let mut list = Vec::new();
            for item in h.get("notes").arr() {
                list.push((at(item.get("a"), "harmony note start")?, at(item.get("b"), "harmony note end")?, number(item.get("pitch"), "harmony note pitch", 60.0, 0.0, 127.0)?));
            }
            Line::Notes(list)
        };
        harmonies.push(Harmony {
            line,
            level_db: number(h.get("level_db"), "harmony level", d.level_db, -60.0, 12.0)?,
            pan: number(h.get("pan"), "harmony pan", d.pan, -1.0, 1.0)?,
            formant: number(h.get("formant"), "harmony formant", d.formant, -12.0, 12.0)?,
            delay_ms: number(h.get("delay_ms"), "harmony timing", d.delay_ms, -100.0, 250.0)?,
            detune_cents: number(h.get("detune_cents"), "harmony tuning", d.detune_cents, -100.0, 100.0)?,
            vibrato: number(h.get("vibrato"), "harmony vibrato", d.vibrato, 0.0, 2.0)?,
        });
    }
    if harmonies.len() > 8 {
        return Err("A clip holds up to eight harmony voices.".into());
    }
    let stretch = number(clip.get("stretch"), "stretch", 1.0, 0.5, 2.0)?;
    let still = |n: &NoteEdit| {
        n.to.is_none() && n.new_a.is_none() && n.new_b.is_none() && n.amount.unwrap_or(0.0) == 0.0 && n.vibrato.unwrap_or(1.0) == 1.0 && n.drift.unwrap_or(1.0) == 1.0 && n.formant.unwrap_or(0.0) == 0.0
    };
    let untouched = harmonies.is_empty()
        && stretch == 1.0
        && tune.amount == 0.0
        && tune.vibrato == 1.0
        && tune.drift == 1.0
        && tune.transpose == 0.0
        && tune.formant == 0.0
        && pitch_line.iter().all(|p| p.1 == 0.0)
        && stretch_line.iter().all(|p| p.1 == 1.0)
        && notes.iter().all(still);
    Ok(if untouched { None } else { Some(Voice { tune, notes, stretch, harmonies, pitch_line, stretch_line }) })
}

/// Where a time of the recording lies on the audio `envelope_of` shapes, in
/// samples, after timing edits, stretch and beat lock.
fn placing(clip: &Value, spec: &Value, from_s: f64, frames: usize) -> Result<impl Fn(f64) -> f64, String> {
    let voice = voice_of(clip, from_s)?;
    let source_frames = number(spec.get("source_frames"), "length", frames as f64, 0.0, 1e10)? as usize;
    let voiced = voice.map(|v| v.time(source_frames));
    let warp: Vec<(f64, f64)> = spec.get("warp").arr().iter().filter_map(|p| Some((p.arr().first()?.num()?, p.arr().get(1)?.num()?))).collect();
    Ok(move |seconds: f64| {
        let mut x = sample(seconds - from_s);
        if let Some(map) = &voiced {
            x = map.output(x);
        }
        if warp.len() > 1 {
            let i = warp.partition_point(|p| p.0 <= x).clamp(1, warp.len() - 1);
            let ((a, fa), (b, fb)) = (warp[i - 1], warp[i]);
            x = fa + (x - a) * if b > a { (fb - fa) / (b - a) } else { 1.0 };
        }
        x
    })
}

/// The gain part of a clip: where `frames` is the length of the audio it is
/// applied to and `warp` maps samples of the voiced piece onto it.
fn envelope_of(clip: &Value, spec: &Value, frames: usize) -> Result<Envelope, String> {
    let from_s = number(spec.get("from_s"), "start", 0.0, 0.0, 1e6)?;
    let shape = |key: &str| -> Result<Shape, String> {
        match clip.get(key).str() {
            None => Ok(Shape::EqualGain),
            Some(name) => Shape::parse(name).ok_or_else(|| format!("Unknown fade shape '{name}'. Known: equal_gain, equal_power, linear, slow, fast.")),
        }
    };
    let place = placing(clip, spec, from_s, frames)?;
    let mut lines = Vec::new();
    let mut drawn = Vec::new();
    for p in clip.get("level").arr() {
        let (Some(t), Some(db)) = (p.arr().first().and_then(Value::num), p.arr().get(1).and_then(Value::num)) else {
            return Err("Each point of a level line is [seconds, dB].".into());
        };
        if !(-96.0..=24.0).contains(&db) || !t.is_finite() {
            return Err("A level line stays between -96 and +24 dB.".into());
        }
        drawn.push((place(t), db));
    }
    drawn.sort_by(|a, b| a.0.total_cmp(&b.0));
    if !drawn.is_empty() {
        lines.push(drawn);
    }
    let mut words: Vec<(f64, f64, f64)> = Vec::new();
    for w in clip.get("words").arr() {
        let db = number(w.get("db"), "word level", 0.0, -96.0, 24.0)?;
        if db == 0.0 {
            continue;
        }
        let a = number(w.get("a"), "word start", 0.0, 0.0, 1e6)?;
        let b = number(w.get("b"), "word end", a, 0.0, 1e6)?;
        words.push((place(a), place(b), db));
    }
    words.sort_by(|a, b| a.0.total_cmp(&b.0));
    if !words.is_empty() {
        // 10 ms outside each word, so the word itself is at its level from edge to edge.
        let ramp = 0.01 * RATE;
        let mut line: Vec<(f64, f64)> = Vec::new();
        for (i, &(a, b, db)) in words.iter().enumerate() {
            let after = if i > 0 { words[i - 1].1 } else { f64::NEG_INFINITY };
            let before = words.get(i + 1).map_or(f64::INFINITY, |w| w.0);
            if a - ramp > after + ramp {
                line.push((a - ramp, 0.0));
            }
            line.push((a, db));
            line.push((b.max(a), db));
            if before - ramp > b + ramp {
                line.push((b + ramp, 0.0));
            }
        }
        lines.push(line);
    }
    let length = |key: &str| -> Result<usize, String> { Ok(sample(number(clip.get(key), "fade", 0.0, 0.0, 1e6)?) as usize) };
    Ok(Envelope {
        gain_db: number(clip.get("gain_db"), "gain", 0.0, -96.0, 24.0)?,
        fade_in: length("fade_in_s")?,
        fade_out: length("fade_out_s")?,
        in_shape: shape("fade_in_shape")?,
        out_shape: shape("fade_out_shape")?,
        lines,
    })
}

unsafe fn parsed(ptr: *const u8, len: usize) -> Result<Value, String> {
    let text = core::str::from_utf8(core::slice::from_raw_parts(ptr, len)).map_err(|_| "Not UTF-8".to_string())?;
    json::parse(text)
}

fn done(result: Result<(), String>) -> u32 {
    match result {
        Ok(()) => {
            say(String::new());
            0
        }
        Err(reason) => {
            say(reason);
            1
        }
    }
}

/// Frames the voice stage gives for a piece of `frames`: 0 when the clip leaves
/// the recording as it is, -1 with the reason in the text on a bad clip.
///
/// # Safety
/// `spec` names UTF-8 in core memory: `{"clip": {...}, "from_s": 0}`.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_voice_frames(spec: *const u8, len: usize, frames: usize) -> f64 {
    let result = parsed(spec, len).and_then(|v| frames_of_spec(&v, frames));
    match result {
        Ok(n) => n as f64,
        Err(reason) => {
            say(reason);
            -1.0
        }
    }
}

/// Sings the piece as the clip says into `out`, which holds
/// `paw_clip_voice_frames` frames. Returns 0, or 1 with the reason in the text.
///
/// # Safety
/// `audio` holds `frames` and `out` holds `out_frames` interleaved stereo frames.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_voice(spec: *const u8, len: usize, audio: *const f32, frames: usize, out: *mut f32, out_frames: usize) -> u32 {
    let result = parsed(spec, len).and_then(|v| {
        if out_frames != frames_of_spec(&v, frames)? {
            return Err("The output has the wrong length.".into());
        }
        make(&v, core::slice::from_raw_parts(audio, frames * 2), 0, core::slice::from_raw_parts_mut(out, out_frames * 2))
    });
    done(result)
}

/// What the clip makes the piece sing, as JSON in the text: `{"t", "midi",
/// "notes": [{"a", "b", "pitch"}], "harmonies": [[...]]}`. `t` places each value
/// of `midi` in the result; times are seconds from the result's start.
///
/// # Safety
/// `spec` names UTF-8 in core memory: `{"clip": {...}, "from_s": 0}`; `audio`
/// holds `frames` interleaved stereo frames.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_sings(spec: *const u8, len: usize, audio: *const f32, frames: usize) -> u32 {
    let result = parsed(spec, len).and_then(|v| {
        let from_s = number(v.get("from_s"), "start", 0.0, 0.0, 1e6)?;
        let voice = voice_of(v.get("clip"), from_s)?.unwrap_or_default();
        let audio = core::slice::from_raw_parts(audio, frames * 2);
        let mono: Vec<f32> = audio.chunks(2).map(|c| 0.5 * (c[0] + c[1])).collect();
        let s = stretch::sings(analysed(&mono), &voice, frames);
        let short = |x: f64, k: f64| if x.is_nan() { Value::Null } else { n(round(x * k) / k) };
        let line = |x: &[f64]| Value::Arr(x.iter().map(|&m| short(m, 1000.0)).collect());
        let notes = s
            .notes
            .iter()
            .map(|&(a, b, pitch)| obj(vec![("a", n(a / RATE)), ("b", n(b / RATE)), ("pitch", short(pitch, 1000.0))]))
            .collect();
        say(json::text(&obj(vec![
            ("t", Value::Arr(s.at.iter().map(|&x| short(x / RATE, 100000.0)).collect())),
            ("midi", line(&s.midi)),
            ("notes", Value::Arr(notes)),
            ("harmonies", Value::Arr(s.harmonies.iter().map(|h| line(h)).collect())),
        ])));
        Ok(())
    });
    match result {
        Ok(()) => 0,
        Err(reason) => {
            say(reason);
            1
        }
    }
}

/// Lays a piece onto a track with the clip's gain, fades and level lines.
/// `spec`: `{"clip": {...}, "from_s": 0, "source_frames": n, "warp": [[in, out], ...],
/// "start_s": s, "window": frame}`: the clip starts `start_s` into the song and
/// the track buffer at song frame `window`.
///
/// # Safety
/// `audio` holds `frames` and `track` holds `track_frames` interleaved stereo frames.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_mix(spec: *const u8, len: usize, audio: *const f32, frames: usize, track: *mut f32, track_frames: usize) -> u32 {
    let result = parsed(spec, len).and_then(|v| {
        let env = envelope_of(v.get("clip"), &v, frames)?;
        let start = number(v.get("start_s"), "place", 0.0, -1e6, 1e6)?;
        let window = number(v.get("window"), "window", 0.0, 0.0, 1e10)?;
        let at = (sample(start) - window) as i64;
        clipmix::mix(core::slice::from_raw_parts_mut(track, track_frames * 2), core::slice::from_raw_parts(audio, frames * 2), at, &env);
        Ok(())
    });
    done(result)
}

/// Turns `count` times of the recording (seconds) into times in the clip's
/// sound, in place: the same map `paw_clip_mix` lays fades and level lines by.
/// `spec` is as for `paw_clip_mix`.
///
/// # Safety
/// `spec` names UTF-8 in core memory; `times` holds `count` values.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_place(spec: *const u8, len: usize, times: *mut f32, count: usize) -> u32 {
    done(parsed(spec, len).and_then(|v| {
        let from_s = number(v.get("from_s"), "start", 0.0, 0.0, 1e6)?;
        let place = placing(v.get("clip"), &v, from_s, 0)?;
        for t in core::slice::from_raw_parts_mut(times, count) {
            *t = (place(*t as f64) / RATE) as f32;
        }
        Ok(())
    }))
}

/// Reads a clip as the engine will and says what is wrong with it: 0, or 1 with
/// the reason in the text.
///
/// # Safety
/// `spec` names UTF-8 in core memory: `{"clip": {...}}`.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_check(spec: *const u8, len: usize) -> u32 {
    done(parsed(spec, len).and_then(|v| {
        let clip = v.get("clip");
        let voice = voice_of(clip, 0.0)?;
        named(clip, "heard")?;
        if named(clip, "method")?.is_some_and(|m| m.1.is_some()) && voice.as_ref().is_some_and(voice_only) {
            return Err("Tuning, note changes, formants and harmonies need the method 'voice'.".into());
        }
        modern(clip)?;
        envelope_of(clip, &v, 2).map(|_| ())
    }))
}

/// Room for `floats` samples, aligned for them. Free it with the same count.
#[no_mangle]
pub extern "C" fn paw_clip_buffer(floats: usize) -> *mut f32 {
    let mut v = vec![0.0f32; floats.max(1)].into_boxed_slice();
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p
}

/// # Safety
/// `ptr` and `floats` come from `paw_clip_buffer`.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_buffer_free(ptr: *mut f32, floats: usize) {
    drop(Box::from_raw(core::ptr::slice_from_raw_parts_mut(ptr, floats.max(1))));
}

/// The pitch and notes of a piece, as JSON in the text: `{"hop_s", "midi", "rms_db",
/// "notes": [{"a", "b", "pitch"}]}`, times in seconds from the piece's start.
///
/// # Safety
/// `audio` holds `frames` interleaved stereo frames.
#[no_mangle]
pub unsafe extern "C" fn paw_clip_analyze(audio: *const f32, frames: usize) -> u32 {
    let audio = core::slice::from_raw_parts(audio, frames * 2);
    let mono: Vec<f32> = audio.chunks(2).map(|c| 0.5 * (c[0] + c[1])).collect();
    let a = analysed(&mono);
    let short = |x: f64, k: f64| if x.is_nan() { Value::Null } else { n(round(x * k) / k) };
    let notes = a
        .notes
        .iter()
        .map(|note| obj(vec![("a", n(note.a as f64 / RATE)), ("b", n(note.b as f64 / RATE)), ("pitch", short(note.pitch, 1000.0))]))
        .collect();
    say(json::text(&obj(vec![
        ("v", n(1.0)),
        ("hop_s", n(HOP as f64 / RATE)),
        ("midi", Value::Arr(a.midi.iter().map(|&m| short(m, 1000.0)).collect())),
        ("rms_db", Value::Arr(a.rms_db.iter().map(|&m| short(m, 10.0)).collect())),
        ("notes", Value::Arr(notes)),
    ])));
    0
}
