//! The EQ's curve for a picture or an agent: what the filters that run do at
//! each frequency, from the same code that makes them. No audio is involved.
//!
//! `paw_eq_curve` takes a stage as the song holds it, plus an optional
//! `"moves"` list with the present movement of each band in dB (the tool's
//! `move_n` meters), and frequencies.

use super::design::{times, Designer};
use super::linear;
use super::{band_of, AMOUNT, CHANNEL, ON, PHASE};
use crate::json::{self, Value};
use crate::session::control_value;
use crate::math::log10;

/// The processor's own square root: exact by the IEEE rules, so every host gets
/// the same bits, and far cheaper than the library's in WebAssembly.
fn sqrt(x: f64) -> f64 {
    x.sqrt()
}

/// Columns written per frequency.
pub const COLUMNS: [&str; 4] = ["left_db", "right_db", "mid_db", "side_db"];

/// A two by two matrix of complex numbers: [ll, lr, rl, rr].
type Matrix = [(f64, f64); 4];

fn apply(channel: usize, h: (f64, f64), m: Matrix) -> Matrix {
    let d = ((h.0 - 1.0) * 0.5, h.1 * 0.5);
    let one = (1.0 + d.0, d.1);
    let minus = (-d.0, -d.1);
    let (unit, zero) = ((1.0, 0.0), (0.0, 0.0));
    let b: Matrix = match channel {
        1 => [one, d, d, one],
        2 => [one, minus, minus, one],
        3 => [h, zero, zero, unit],
        4 => [unit, zero, zero, h],
        _ => [h, zero, zero, h],
    };
    let add = |a: (f64, f64), c: (f64, f64)| (a.0 + c.0, a.1 + c.1);
    [
        add(times(b[0], m[0]), times(b[1], m[2])),
        add(times(b[0], m[1]), times(b[1], m[3])),
        add(times(b[2], m[0]), times(b[3], m[2])),
        add(times(b[2], m[1]), times(b[3], m[3])),
    ]
}

fn db(x: (f64, f64)) -> f64 {
    (20.0 * log10(sqrt(x.0 * x.0 + x.1 * x.1).max(1e-10))).max(-200.0)
}

/// [left, right, mid, side] in dB at every frequency: how much of a sound in
/// that part comes out in the same part.
pub fn curve(stage: &Value, freqs: &[f64]) -> Result<Vec<[f64; 4]>, String> {
    let def = &super::DEFS[0];
    let params = stage.get("params");
    let top = |i: usize| -> Result<f64, String> {
        let c = &def.controls[i];
        match params.get(c.name) {
            Value::Null => Ok(c.default),
            v => control_value(c, v, c.name),
        }
    };
    let (amount, is_linear) = (top(AMOUNT)?, top(PHASE)? >= 0.5);
    let group = &def.groups[0];
    let items = params.get("bands").arr();
    if items.len() > group.max {
        return Err(format!("at most {} bands", group.max));
    }
    let moves = stage.get("moves").arr();
    let designer = Designer::default();
    let mut bands = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let mut values: Vec<f64> = group.controls.iter().map(|c| c.default).collect();
        for (name, x) in item.obj() {
            if name == "id" || name == "key" {
                continue;
            }
            let c = group.controls.iter().position(|c| c.name == name).ok_or_else(|| format!("unknown control 'bands.{name}'"))?;
            values[c] = control_value(&group.controls[c], x, name)?;
        }
        if values[ON] < 0.5 {
            continue;
        }
        let moved = moves.get(i).and_then(Value::num).unwrap_or(0.0);
        bands.push((values, moved));
    }
    let mix = match stage.get("mix") {
        Value::Null => 1.0,
        v => v.num().ok_or("mix must be a number")?,
    };
    let bypass = matches!(stage.get("bypass"), Value::Bool(true));
    // The level correction moves with the material and is not part of the curve.
    let fixed = stage.get("out_db").num().unwrap_or(0.0);
    let still: Vec<_> = bands.iter().map(|(v, _)| (band_of(v, amount, 0.0), v[CHANNEL] as usize)).collect();
    let running: Vec<_> = bands
        .iter()
        .map(|(v, moved)| {
            let sections = if is_linear {
                let mut band = band_of(v, amount, 0.0);
                band.db = if band.shape.has_gain() { *moved * amount / 100.0 } else { 0.0 };
                band.cut_db = 0.0;
                (*moved != 0.0).then(|| designer.band(&band).0)
            } else {
                Some(designer.band(&band_of(v, amount, *moved)).0)
            };
            (sections, v[CHANNEL] as usize)
        })
        .collect();
    Ok(freqs
        .iter()
        .map(|&f| {
            let mut m: Matrix = if is_linear {
                let r = linear::response(&still, f);
                [(r[0], 0.0), (r[1], 0.0), (r[2], 0.0), (r[3], 0.0)]
            } else {
                [(1.0, 0.0), (0.0, 0.0), (0.0, 0.0), (1.0, 0.0)]
            };
            for (sections, channel) in &running {
                let Some(sections) = sections else { continue };
                let h = sections.iter().filter(|s| !s.is_through()).fold((1.0, 0.0), |h, s| times(h, s.response(f)));
                m = apply(*channel, h, m);
            }
            if bypass {
                return [0.0; 4];
            }
            let gain = crate::math::db_to_lin(fixed);
            let identity = [(1.0, 0.0), (0.0, 0.0), (0.0, 0.0), (1.0, 0.0)];
            for (v, one) in m.iter_mut().zip(identity) {
                *v = (one.0 + mix * (v.0 * gain - one.0), mix * v.1 * gain);
            }
            let half = |a: (f64, f64), b: (f64, f64)| ((a.0 + b.0) * 0.5, (a.1 + b.1) * 0.5);
            let neg = |a: (f64, f64)| (-a.0, -a.1);
            let mid = half(half(m[0], m[1]), half(m[2], m[3]));
            let side = half(half(m[0], neg(m[1])), half(neg(m[2]), m[3]));
            [db(m[0]), db(m[3]), db((mid.0 * 2.0, mid.1 * 2.0)), db((side.0 * 2.0, side.1 * 2.0))]
        })
        .collect())
}

/// Writes four numbers (`COLUMNS`) per frequency into `out`. Returns 0, or 1
/// when the stage could not be read.
///
/// # Safety
/// `stage` and `len` name UTF-8 in core memory; `freqs` holds `count` 32-bit
/// floats and `out` has room for `4 * count`. All come from `paw_alloc`.
#[no_mangle]
pub unsafe extern "C" fn paw_eq_curve(stage: *const u8, len: usize, freqs: *const f32, count: usize, out: *mut f32) -> u32 {
    let text = core::str::from_utf8(core::slice::from_raw_parts(stage, len)).ok();
    let f: Vec<f64> = (0..count).map(|i| core::ptr::read_unaligned(freqs.add(i)) as f64).collect();
    let result = text.and_then(|t| json::parse(t).ok()).and_then(|v| curve(&v, &f).ok());
    let Some(result) = result else { return 1 };
    for (i, row) in result.iter().enumerate() {
        for (c, v) in row.iter().enumerate() {
            core::ptr::write_unaligned(out.add(4 * i + c), *v as f32);
        }
    }
    0
}
