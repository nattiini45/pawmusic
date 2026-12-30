//! The plain functions hosts use to play a part on the string instruments; see `engine/CONTRACT.md`.
//! One part is open at a time: open it, hand over the recordings it asks for, then run it to its end.

use crate::strings::Instrument;

const FRAMES: usize = 4096;

struct State {
    part: Option<Box<Instrument>>,
    text: Vec<u8>,
    out: Vec<f32>,
}

static mut STATE: Option<State> = None;

fn state() -> &'static mut State {
    // The core is single threaded: every instance has its own memory.
    unsafe { (*core::ptr::addr_of_mut!(STATE)).get_or_insert_with(|| State { part: None, text: Vec::new(), out: vec![0.0; 2 * FRAMES] }) }
}

fn answer(result: Result<String, String>) -> u32 {
    let (code, text) = match result {
        Ok(text) => (0, text),
        Err(text) => (1, text),
    };
    state().text = text.into_bytes();
    code
}

#[no_mangle]
pub extern "C" fn paw_strings_text() -> *const u8 {
    state().text.as_ptr()
}

#[no_mangle]
pub extern "C" fn paw_strings_text_len() -> usize {
    state().text.len()
}

/// Plans a part. Returns 0 with the plan in the text buffer, or 1 with the reason.
///
/// # Safety
/// `ptr` and `len` name UTF-8 in core memory.
#[no_mangle]
pub unsafe extern "C" fn paw_strings_open(ptr: *const u8, len: usize) -> u32 {
    state().part = None;
    let text = core::str::from_utf8(core::slice::from_raw_parts(ptr, len)).map_err(|_| "Not UTF-8".to_string());
    answer(text.and_then(Instrument::new).map(|part| {
        let summary = part.summary();
        state().part = Some(Box::new(part));
        summary
    }))
}

/// Hands over recording `id`: `frames` of interleaved audio at 48 kHz with 1 or 2 channels.
///
/// # Safety
/// `data` holds `frames * channels` floats in core memory.
#[no_mangle]
pub unsafe extern "C" fn paw_strings_sample(id: usize, data: *const u8, frames: usize, channels: usize) -> u32 {
    let result = (|| {
        let part = state().part.as_mut().ok_or("No part is open")?;
        if !(1..=2).contains(&channels) || frames > 48_000 * 120 {
            return Err("That is not a recording of this bank".to_string());
        }
        let samples = (0..frames * channels).map(|i| core::ptr::read_unaligned(data.add(4 * i).cast::<f32>())).collect();
        part.sample(id, samples, channels)
    })();
    answer(result.map(|()| String::new()))
}

/// Where `paw_strings_run` leaves interleaved stereo.
#[no_mangle]
pub extern "C" fn paw_strings_buffer() -> *const f32 {
    state().out.as_ptr()
}

/// The next `frames` of the part, at most 4096. Returns 0, or 1 with the reason in the text buffer.
#[no_mangle]
pub extern "C" fn paw_strings_run(frames: usize) -> u32 {
    let State { part, out, .. } = state();
    let result = match part {
        Some(part) => part.ready().map(|()| {
            part.render(&mut out[..2 * frames.min(FRAMES)]);
        }),
        None => Err("No part is open".to_string()),
    };
    match result {
        Ok(()) => 0,
        Err(e) => answer(Err(e)),
    }
}

#[no_mangle]
pub extern "C" fn paw_strings_close() {
    state().part = None;
}
