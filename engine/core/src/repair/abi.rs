//! The plain functions hosts call for repairs. A step goes in as JSON, audio as
//! interleaved stereo in buffers from `paw_repair_buffer`, and text comes out
//! through one buffer.

use super::{describe, lookup, Audio, Params, Report};
use crate::json::{self, Value};

static mut TEXT: Vec<u8> = Vec::new();

#[allow(static_mut_refs)]
fn say(text: String) {
    // The core is single threaded: every instance has its own memory.
    unsafe { TEXT = text.into_bytes() }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn paw_repair_text() -> *const u8 {
    unsafe { TEXT.as_ptr() }
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn paw_repair_text_len() -> usize {
    unsafe { TEXT.len() }
}

#[no_mangle]
pub extern "C" fn paw_repair_describe() {
    say(describe());
}

#[no_mangle]
pub extern "C" fn paw_repair_buffer(samples: usize) -> *mut f32 {
    let mut v = vec![0.0f32; samples.max(1)];
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p
}

/// # Safety
/// `ptr` and `samples` come from `paw_repair_buffer`.
#[no_mangle]
pub unsafe extern "C" fn paw_repair_buffer_free(ptr: *mut f32, samples: usize) {
    drop(Vec::from_raw_parts(ptr, samples.max(1), samples.max(1)));
}

/// Run one step `{"tool": …, "params": {…}}`, or with `out` null only find.
fn step(spec: &str, input: &[f32], reference: Option<&[f32]>, out: Option<&mut [f32]>) -> Result<Report, String> {
    let spec = json::parse(spec)?;
    let kind = spec.get("tool").str().ok_or("A repair step names its 'tool'.")?;
    let repair = lookup(kind)?;
    let none = Value::Obj(Vec::new());
    let value = match spec.get("params") {
        Value::Null => &none,
        v => v,
    };
    let params = Params::new(repair.kind, value, repair.controls, repair.lists)?;
    let mut audio = Audio::from_interleaved(input);
    if repair.reference {
        let other = reference.ok_or_else(|| format!("Repair '{kind}' needs the other track's recording."))?;
        audio.reference = Some(Box::new(Audio::from_interleaved(other)));
    }
    match out {
        None => (repair.find)(&audio, &params),
        Some(out) => {
            let report = (repair.run)(&mut audio, &params)?;
            out.copy_from_slice(&audio.interleaved());
            Ok(report)
        }
    }
}

/// Returns 0 and leaves the result in the text buffer, or 1 and leaves the reason.
/// `out` may be null (find only); otherwise it holds `frames * 2` samples.
///
/// # Safety
/// The pointers come from `paw_alloc` and `paw_repair_buffer` with these sizes.
#[no_mangle]
pub unsafe extern "C" fn paw_repair(
    spec: *const u8,
    spec_len: usize,
    input: *const f32,
    frames: usize,
    reference: *const f32,
    reference_frames: usize,
    out: *mut f32,
) -> i32 {
    let text = core::str::from_utf8(core::slice::from_raw_parts(spec, spec_len)).unwrap_or("");
    let input = core::slice::from_raw_parts(input, frames * 2);
    let reference = (!reference.is_null()).then(|| core::slice::from_raw_parts(reference, reference_frames * 2));
    let out = (!out.is_null()).then(|| core::slice::from_raw_parts_mut(out, frames * 2));
    match step(text, input, reference, out) {
        Ok(report) => {
            say(report.text());
            0
        }
        Err(reason) => {
            say(reason);
            1
        }
    }
}
