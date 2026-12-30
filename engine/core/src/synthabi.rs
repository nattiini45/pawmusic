//! The plain functions hosts use to play the built-in instruments; see `engine/CONTRACT.md`. One instrument is
//! open at a time: open it, then for every block write its events and run it.

use crate::json;
use crate::synth::{Change, Event, Instrument, Settings, Synth};

const FRAMES: usize = 4096;
const EVENTS: usize = 4096;
/// Numbers of one event: at, kind, channel, key, value, id, variation.
const FIELDS: usize = 7;

struct State {
    synth: Option<Box<Synth>>,
    text: Vec<u8>,
    events: Vec<f64>,
    list: Vec<Event>,
    out: Vec<f32>,
}

static mut STATE: Option<State> = None;

#[allow(static_mut_refs)]
fn state() -> &'static mut State {
    // The core is single threaded: every instance has its own memory.
    unsafe {
        STATE.get_or_insert_with(|| State { synth: None, text: Vec::new(), events: vec![0.0; EVENTS * FIELDS], list: Vec::with_capacity(EVENTS), out: vec![0.0; 2 * FRAMES] })
    }
}

fn fail(text: String) -> u32 {
    state().text = text.into_bytes();
    1
}

#[no_mangle]
pub extern "C" fn paw_inst_text() -> *const u8 {
    state().text.as_ptr()
}

#[no_mangle]
pub extern "C" fn paw_inst_text_len() -> usize {
    state().text.len()
}

/// Opens an instrument: {"name": "saw", "params": {…}}. Returns 0, or 1 with the reason in the text buffer.
///
/// # Safety
/// `ptr` and `len` name UTF-8 in core memory.
#[no_mangle]
pub unsafe extern "C" fn paw_inst_open(ptr: *const u8, len: usize) -> u32 {
    state().synth = None;
    let settings = core::str::from_utf8(core::slice::from_raw_parts(ptr, len))
        .map_err(|_| "Not UTF-8".to_string())
        .and_then(json::parse)
        .and_then(|v| Settings::read(&v));
    match settings {
        Ok(settings) => {
            state().synth = Some(Box::new(Synth::new(settings)));
            0
        }
        Err(text) => fail(text),
    }
}

/// Where the host writes the events of the next block, room for `paw_inst_capacity` of them.
#[no_mangle]
pub extern "C" fn paw_inst_events() -> *mut f64 {
    state().events.as_mut_ptr()
}

#[no_mangle]
pub extern "C" fn paw_inst_capacity() -> usize {
    EVENTS
}

/// Where `paw_inst_run` leaves interleaved stereo.
#[no_mangle]
pub extern "C" fn paw_inst_buffer() -> *const f32 {
    state().out.as_ptr()
}

/// The next `frames`, at most 4096, with the first `count` events, in the order of their sample.
#[no_mangle]
pub extern "C" fn paw_inst_run(frames: usize, count: usize) -> u32 {
    let State { synth, events, list, out, .. } = state();
    let Some(synth) = synth else { return fail("No instrument is open".to_string()) };
    if frames > FRAMES || count > EVENTS {
        return fail(format!("A block is at most {FRAMES} samples and {EVENTS} events"));
    }
    list.clear();
    for e in events[..count * FIELDS].chunks_exact(FIELDS) {
        let change = match e[1] as u8 {
            0 => Change::On { velocity: e[4] as f32, variation: e[6] as u32 },
            1 => Change::Off,
            2 => Change::Wheel(e[4] as f32),
            _ => Change::Control { number: e[3] as u8, value: e[4] as f32 },
        };
        list.push(Event { at: e[0] as u32, channel: e[2] as u8, pitch: (e[3] as u8).min(127), id: e[5] as u32, change });
    }
    synth.block(list, &mut out[..2 * frames]);
    0
}

#[no_mangle]
pub extern "C" fn paw_inst_close() {
    state().synth = None;
}
