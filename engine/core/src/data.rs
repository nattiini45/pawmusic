//! What a stage carries besides its controls: a recording the host registered
//! (an impulse response for `paw:cabinet`) and the notes it plays
//! (`paw:vocoder`). Both are read while a stage is built, never while it plays.

use std::cell::RefCell;
use std::rc::Rc;

/// The longest recording taken, in samples at 48 kHz (10 s).
pub const LONGEST: usize = 480_000;
/// The most notes one stage takes.
pub const MOST_NOTES: usize = 100_000;

/// A stereo recording at 48 kHz.
pub struct Sound {
    pub channels: [Vec<f32>; 2],
}

/// A note as the song holds it: in quarter notes from the song's start.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Beat {
    pub beat: f64,
    pub beats: f64,
    /// MIDI note number, 69 is 440 Hz.
    pub pitch: f64,
    /// 0 to 127.
    pub velocity: f64,
}

/// A note in song samples.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Note {
    pub start: i64,
    pub end: i64,
    pub pitch: f64,
    pub velocity: f64,
}

/// What a tool is handed once it is built.
pub struct StageData {
    pub sound: Option<Rc<Sound>>,
    /// In order of their start.
    pub notes: Vec<Note>,
}

/// Beats to samples at the song's tempo, so a jump and a straight run agree.
pub fn timed(beats: &[Beat], quarter: f64) -> Vec<Note> {
    let mut notes: Vec<Note> = beats
        .iter()
        .map(|b| Note { start: crate::math::round(b.beat * quarter) as i64, end: crate::math::round((b.beat + b.beats) * quarter) as i64, pitch: b.pitch, velocity: b.velocity })
        .filter(|n| n.end > n.start)
        .collect();
    notes.sort_by_key(|n| (n.start, n.pitch as i64));
    notes
}

thread_local! {
    static SOUNDS: RefCell<Vec<(String, Rc<Sound>)>> = const { RefCell::new(Vec::new()) };
}

/// Takes interleaved stereo at 48 kHz under `name`, replacing what had it.
pub fn register(name: &str, interleaved: &[f32]) -> Result<(), String> {
    let frames = interleaved.len() / 2;
    if frames == 0 || frames > LONGEST {
        return Err(format!("The sound '{name}' must be between 1 sample and {} s long", LONGEST / 48_000));
    }
    let side = |c: usize| (0..frames).map(|i| interleaved[2 * i + c]).map(|v| if v.is_finite() { v } else { 0.0 }).collect();
    let sound = Rc::new(Sound { channels: [side(0), side(1)] });
    SOUNDS.with(|s| {
        let mut s = s.borrow_mut();
        // The same recording again stays the same one, so its tools keep running.
        if s.iter().any(|(n, old)| n == name && old.channels == sound.channels) {
            return;
        }
        s.retain(|(n, _)| n != name);
        s.push((name.to_string(), sound));
    });
    Ok(())
}

pub fn find(name: &str) -> Option<Rc<Sound>> {
    SOUNDS.with(|s| s.borrow().iter().find(|(n, _)| n == name).map(|(_, s)| s.clone()))
}

/// Forgets every sound no stage of the loaded song names.
pub fn keep(names: &[String]) {
    SOUNDS.with(|s| s.borrow_mut().retain(|(n, _)| names.contains(n)));
}
