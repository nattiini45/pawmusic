//! What an effect is doing, for a picture in Studio: the movement of
//! `paw:chorus` and the steps of `paw:chop`, from the same code that plays them.
//! The other effects' pictures are drawn from sound run through the core.
//!
//! `paw_picture` takes a stage as the song holds it and a list of positions: for
//! the chorus, points of its movement in cycles; for the chop, step numbers.

use super::{chop, chorus};
use crate::json::{self, Value};
use crate::session::control_value;
use crate::tool::{Def, Params};

fn params(def: &Def, stage: &Value) -> Result<Params, String> {
    let held = stage.get("params");
    let read = |controls: &[crate::tool::Control], item: &Value| -> Result<Vec<f64>, String> {
        controls.iter().map(|c| match item.get(c.name) {
            Value::Null => Ok(c.default),
            v => control_value(c, v, c.name),
        }).collect()
    };
    let mut groups = Vec::new();
    for group in def.groups {
        let items = held.get(group.name).arr();
        if items.len() > group.max {
            return Err(format!("at most {} {}", group.max, group.name));
        }
        groups.push((group.controls.len(), items.iter().map(|i| read(group.controls, i)).collect::<Result<Vec<_>, _>>()?));
    }
    Ok(Params::new(read(def.controls, held)?, groups))
}

/// How many numbers each position has, and the numbers.
pub fn picture(stage: &Value, at: &[f64]) -> Result<(usize, Vec<f64>), String> {
    match stage.get("fx").str() {
        Some("paw:chorus") => Ok(chorus::picture(&params(&chorus::DEFS[0], stage)?, at)),
        Some("paw:chop") => Ok(chop::picture(&params(&chop::DEFS[0], stage)?, at)),
        _ => Err("this tool has no picture of its own".into()),
    }
}

/// Writes the picture into `out` and returns the numbers per position, or 0 when
/// the stage could not be read or `room` is too small.
///
/// # Safety
/// `stage` and `len` name UTF-8 in core memory; `at` holds `count` 32-bit floats
/// and `out` has room for `room`. All come from `paw_alloc`.
#[no_mangle]
pub unsafe extern "C" fn paw_picture(stage: *const u8, len: usize, at: *const f32, count: usize, out: *mut f32, room: usize) -> usize {
    let text = core::str::from_utf8(core::slice::from_raw_parts(stage, len)).ok();
    let at: Vec<f64> = (0..count).map(|i| core::ptr::read_unaligned(at.add(i)) as f64).collect();
    let result = text.and_then(|t| json::parse(t).ok()).and_then(|v| picture(&v, &at).ok());
    let Some((width, values)) = result else { return 0 };
    if values.len() > room {
        return 0;
    }
    for (i, v) in values.iter().enumerate() {
        core::ptr::write_unaligned(out.add(i), *v as f32);
    }
    width
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::*;
    use core::f64::consts::PI;

    fn drawn(kind: &str, params: &str, at: &[f64]) -> (usize, Vec<f64>) {
        picture(&json::parse(&format!(r#"{{"fx":"{kind}","params":{params}}}"#)).unwrap(), at).unwrap()
    }

    fn heard(kind: &str, params: &str, x: &Stereo) -> Vec<f32> {
        let song = one_tool(kind, params, r#""auto_level":false"#, false);
        render(&song, &[("T", x)], x[0].len(), Options::default()).unwrap().post("T")[0].clone()
    }

    /// What comes out after one click at `from`.
    fn click(kind: &str, params: &str, from: usize, long: usize) -> Vec<f32> {
        let x = stereo(from + long, |i| if i == from { (0.5, 0.5) } else { (0.0, 0.0) });
        heard(kind, params, &x)[from..].iter().map(|v| v * 2.0).collect()
    }

    #[test]
    fn the_drawn_voices_are_where_the_copies_are_heard() {
        for mode in ["chorus", "doubler"] {
            let params = format!(r#"{{"mode":"{mode}","voices":2,"rate_hz":0.02,"depth_pct":100,"spread_pct":0,"low_hz":20}}"#);
            let from = 480_000;
            let out = click("paw:chorus", &params, from, 4800);
            let (width, values) = drawn("paw:chorus", &params, &[from as f64 * 0.02 / 48_000.0]);
            assert_eq!(width, 12);
            for voice in 0..2 {
                let at = values[2 * voice] * 48.0;
                let near = (at as usize - 40..at as usize + 40).max_by(|&a, &b| out[a].abs().total_cmp(&out[b].abs())).unwrap();
                assert!((near as f64 - at).abs() < 3.0 && out[near].abs() > 0.2, "{mode} voice {voice}: drawn {at}, heard {near} at {}", out[near]);
            }
            // The fake: the picture of another moment points elsewhere.
            let (_, other) = drawn("paw:chorus", &params, &[0.6]);
            assert!((other[0] - values[0]).abs() * 48.0 > 40.0, "{mode}");
        }
    }

    #[test]
    fn the_drawn_notches_are_the_ones_heard() {
        let (low, high, count) = chorus::PICTURE_HZ;
        for mode in ["flanger", "phaser"] {
            let params = format!(r#"{{"mode":"{mode}","rate_hz":0.02,"depth_pct":60,"feedback_pct":60,"spread_pct":0}}"#);
            // The crest of the sweep, where it stands still for a moment.
            let out = click("paw:chorus", &params, 600_000, 9600);
            let (width, values) = drawn("paw:chorus", &params, &[0.25, 0.75]);
            assert_eq!(width, count);
            let apart = |column: &[f64]| {
                (0..count).filter(|&i| column[i] > -15.0).map(|i| {
                    let w = 2.0 * PI * low * (high / low).powf(i as f64 / (count - 1) as f64) / 48_000.0;
                    let (re, im) = out.iter().enumerate().fold((0.0, 0.0), |(re, im), (n, &v)| (re + v as f64 * (w * n as f64).cos(), im - v as f64 * (w * n as f64).sin()));
                    (10.0 * (re * re + im * im).log10() - column[i]).abs()
                }).fold(0.0f64, f64::max)
            };
            assert!(apart(&values[..count]) < 0.5, "{mode} {}", apart(&values[..count]));
            assert!(apart(&values[count..]) > 3.0, "{mode}: the other end of the sweep reads the same");
        }
    }

    #[test]
    fn the_drawn_steps_are_the_ones_heard() {
        // Every 1/16 at 120 bpm has its own level, so the output says which step it came from.
        let level = |k: usize| 0.05 + 0.02 * (k % 16) as f64;
        let x = stereo(32 * 6000, |i| {
            let v = (level(i / 6000) * (2.0 * PI * 1000.0 * i as f64 / 48_000.0).sin()) as f32;
            (v, v)
        });
        for params in [r#"{"pattern":"repeat"}"#, r#"{"pattern":"build","steps":[{"id":"a","step":2,"play":false},{"id":"b","step":6,"from":3}]}"#] {
            let out = heard("paw:chop", params, &x);
            let steps: Vec<f64> = (0..32).map(f64::from).collect();
            let (width, values) = drawn("paw:chop", params, &steps);
            assert_eq!(width, 8);
            let loud = |k: usize| (out[k * 6000 + 200..k * 6000 + 600].iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / 400.0 * 2.0).sqrt();
            let wrong = |shift: usize| (16..31).filter(|&k| {
                let s = &values[(k + shift) * width..];
                let want = if s[0] > 0.5 { level(k - s[1] as usize) } else { 0.0 };
                (loud(k) - want).abs() > 0.006
            }).count();
            assert_eq!(wrong(0), 0, "{params}");
            assert!(wrong(1) > 3, "{params}: a picture one step off must not fit");
        }
    }
}
