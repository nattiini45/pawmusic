//! Guitar noises: the buzz of a pickup and the squeak of a sliding finger. Buzz
//! is taken out with its measured spectrum (`denoise`). A squeak is a sudden
//! rise across the high frequencies that starts no note below; it is turned down
//! to the sound around it, frequency by frequency. Softening the pick's click
//! did not beat leaving it alone by enough in measurement, so it is not offered.

use super::spectrum::Stft;
use super::{denoise, Audio, Mark, Params, Repair, Report, RATE};
use crate::json::{n, Value};
use crate::math::{db_to_lin, lin_to_db};
use crate::tool::Control;

pub const CONTROLS: &[Control] = &[
    Control::linear("buzz_db", "Buzz", "dB", 0.0, 40.0, 0.0, 0.5, "How far buzz and hiss are turned down. It needs a stretch where only the buzz sounds."),
    Control::linear("squeak_db", "Squeaks", "dB", 0.0, 30.0, 12.0, 0.5, "How far finger squeaks are turned down."),
    Control::linear("squeak_sensitivity", "Squeak sensitivity", "", 0.0, 10.0, 5.0, 0.1, "Higher finds fainter squeaks."),
    Control::linear("squeak_lo_hz", "Squeaks from", "Hz", 500.0, 6000.0, 1500.0, 10.0, "The lowest frequency a squeak reaches."),
    Control::linear("squeak_hi_hz", "Squeaks to", "Hz", 2000.0, 16000.0, 8000.0, 10.0, "The highest frequency a squeak reaches."),
];

pub const REPAIR: Repair = Repair {
    kind: "guitar",
    label: "Guitar noises",
    help: "Turns down pickup buzz and finger squeaks and leaves the notes.",
    controls: CONTROLS,
    lists: &["learn", "skip", "only"],
    reference: false,
    find,
    run,
};

const SIZE: usize = 1024;
const HOP: usize = 256;

/// Frames that hold a squeak, as marks in samples.
fn squeaks(audio: &Audio, p: &Params) -> Result<Vec<Mark>, String> {
    let stft = Stft::new(SIZE, HOP);
    let frames = stft.frames(audio.frames());
    let bin = |hz: f64| ((hz / RATE * SIZE as f64) as usize).clamp(1, SIZE / 2);
    let (lo, hi) = (bin(p.num("squeak_lo_hz")), bin(p.num("squeak_hi_hz")));
    if hi <= lo + 2 || frames < 16 {
        return Ok(Vec::new());
    }
    let top_bin = SIZE / 2 + 1;
    let mut power = vec![0.0f32; frames * top_bin];
    let (mut re, mut im) = (vec![0.0; SIZE], vec![0.0; SIZE]);
    for c in 0..audio.work() {
        for k in 0..frames {
            stft.analyze(&audio.ch[c], k, &mut re, &mut im);
            for b in 0..top_bin {
                power[k * top_bin + b] += re[b] * re[b] + im[b] * im[b];
            }
        }
    }
    let row = |k: usize| &power[k * top_bin..(k + 1) * top_bin];
    let sum = |v: &[f32]| v.iter().map(|&x| x as f64).sum::<f64>();
    let loudest = (0..frames).map(|k| sum(&row(k)[lo..hi])).fold(0.0, f64::max);
    let need = 0.66 - 0.035 * (p.num("squeak_sensitivity") - 5.0);
    // The spectrum of the moment before: what a squeak has to stand out from.
    let before = |k: usize| -> Vec<f32> {
        let (from, to) = (k.saturating_sub(40), k.saturating_sub(8).max(1));
        let mut v = Vec::with_capacity(to - from);
        (0..top_bin)
            .map(|b| {
                v.clear();
                v.extend((from..to).map(|i| power[i * top_bin + b]));
                v.sort_by(|a: &f32, b| a.total_cmp(b));
                v[v.len() / 2]
            })
            .collect()
    };
    // Share of the high bins that rose, and how much the low part rose with them.
    let look = |k: usize, usual: &[f32]| -> (f64, f64, f64) {
        let now = row(k);
        let share = (lo..hi).filter(|&b| now[b] > 4.0 * usual[b] && now[b] > 1e-7).count() as f64 / (hi - lo) as f64;
        let rise = sum(&now[lo..hi]) / sum(&usual[lo..hi]).max(1e-9);
        let low = sum(&now[1..lo]) / (sum(&usual[1..lo]) + 1e-3);
        (share, rise, low)
    };
    let mut marks = Vec::new();
    let mut k = 8;
    while k < frames {
        let usual = before(k);
        let (share, _, low) = look(k, &usual);
        if share <= need || low > 2.0 || sum(&row(k)[lo..hi]) < 1e-4 * loudest {
            k += 1;
            continue;
        }
        let (mut end, mut gap, mut strength, mut starts_note) = (k + 1, 0, 0.0f64, false);
        while end + gap < frames && gap <= 3 {
            let (share, rise, low) = look(end + gap, &usual);
            strength = strength.max(lin_to_db(rise) / 2.0);
            starts_note |= low > 4.0 && end + gap - k < 16;
            if share > 0.6 * need && low <= 2.0 {
                end += gap + 1;
                gap = 0;
            } else {
                gap += 1;
            }
        }
        let seconds = (end - k) as f64 * HOP as f64 / RATE;
        if (0.035..=0.6).contains(&seconds) && !starts_note {
            let a = stft.centre(k).max(0) as usize;
            let b = (stft.centre(end - 1).max(0) as usize + HOP).min(audio.frames());
            marks.push(Mark { a, b, strength, channels: 3 });
        }
        k = end + 1;
    }
    let chosen = p.chosen()?;
    marks.retain(|m| chosen(m.a, m.b));
    Ok(marks)
}

/// Turn the marked moments down to the spectrum heard just before and after.
fn quieten(x: &mut [f32], marks: &[Mark], p: &Params) {
    let stft = Stft::new(SIZE, HOP);
    let frames = stft.frames(x.len());
    let bins = stft.bins();
    let hz = RATE / SIZE as f64;
    let (lo, hi) = (p.num("squeak_lo_hz"), p.num("squeak_hi_hz"));
    let floor = db_to_lin(-p.num("squeak_db")) as f32;
    let dry = x.to_vec();
    let (mut re, mut im) = (vec![0.0; SIZE], vec![0.0; SIZE]);
    for m in marks {
        let first = (m.a / HOP).saturating_sub(1) + 1;
        let last = (m.b / HOP + SIZE / HOP - 1).min(frames - 1);
        let spread = 40;
        let mut around: Vec<Vec<f32>> = Vec::new();
        for k in (first.saturating_sub(spread)..first.saturating_sub(3)).chain((last + 4)..(last + spread).min(frames)) {
            stft.analyze(&dry, k, &mut re, &mut im);
            around.push((0..bins).map(|b| re[b] * re[b] + im[b] * im[b]).collect());
        }
        if around.is_empty() {
            continue;
        }
        let usual: Vec<f32> = (0..bins)
            .map(|b| {
                let mut v: Vec<f32> = around.iter().map(|f| f[b]).collect();
                v.sort_by(|a, b| a.total_cmp(b));
                v[v.len() / 2]
            })
            .collect();
        let from = stft.start(first).max(0) as usize;
        let to = ((stft.start(last) + SIZE as isize).max(0) as usize).min(x.len());
        let mut out = vec![0.0f32; x.len()];
        let reach = SIZE / HOP;
        for k in first.saturating_sub(reach)..(last + reach + 1).min(frames) {
            stft.analyze(&dry, k, &mut re, &mut im);
            if (first..=last).contains(&k) {
                for b in 0..bins {
                    let f = b as f64 * hz;
                    if f < lo * 0.8 || f > hi * 1.2 {
                        continue;
                    }
                    let power = re[b] * re[b] + im[b] * im[b];
                    if power > 2.0 * usual[b] {
                        let g = crate::math::sqrt((2.0 * usual[b] / power) as f64) as f32;
                        let g = g.max(floor);
                        re[b] *= g;
                        im[b] *= g;
                    }
                }
            }
            stft.add(&mut re, &mut im, k, &mut out);
        }
        for i in from..to {
            x[i] = out[i];
        }
    }
}

fn buzz(audio: &mut Audio, p: &Params) -> Result<bool, String> {
    let amount = p.num("buzz_db");
    if amount <= 0.0 {
        return Ok(false);
    }
    let learn = p.get("learn");
    if learn.arr().is_empty() {
        return Err("Buzz needs 'learn': [from, to] in seconds, a stretch where only the buzz sounds.".into());
    }
    let settings = Value::Obj(vec![("reduction_db".into(), n(amount)), ("learn".into(), learn.clone()), ("voice".into(), Value::Bool(false))]);
    let params = Params::new("denoise", &settings, denoise::REPAIR.controls, denoise::REPAIR.lists)?;
    (denoise::REPAIR.run)(audio, &params)?;
    Ok(true)
}

fn find(audio: &Audio, p: &Params) -> Result<Report, String> {
    Ok(Report { marks: squeaks(audio, p)?, info: Vec::new() })
}

fn run(audio: &mut Audio, p: &Params) -> Result<Report, String> {
    buzz(audio, p)?;
    let marks = if p.num("squeak_db") > 0.0 { squeaks(audio, p)? } else { Vec::new() };
    for c in 0..audio.work() {
        quieten(&mut audio.ch[c], &marks, p);
    }
    Ok(Report { info: vec![("squeaks", n(marks.len() as f64))], marks })
}
