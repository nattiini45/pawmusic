//! Clicks, crackle and mouth noises. A fault is a short stretch the signal's own
//! all-pole model can't predict from either side (S. V. Vaseghi and P. J. W.
//! Rayner, "Detection and suppression of impulsive noise in speech
//! communication systems", IEE Proc. 137(1), 1990; S. J. Godsill and P. J. W.
//! Rayner, "Digital Audio Restoration", Springer, 1998). The stretch is filled
//! by least squares from both sides (`ar::fill`). Note starts and the regular
//! pulses of a voice are told apart and left alone.

use super::{ar, Audio, Mark, Params, Repair, Report, RATE};
use crate::json::n;
use crate::math::PI;
use crate::tool::Control;

pub const CONTROLS: &[Control] = &[
    Control::choice("kind", "Kind of fault", &["clicks", "crackle", "mouth"], 0, "Single clicks, dense crackle, or lip and tongue noises on a voice."),
    Control::linear("sensitivity", "Sensitivity", "", 0.0, 10.0, 5.0, 0.1, "Higher finds quieter faults, and in the end also sharp playing."),
    Control::linear("max_ms", "Longest fault", "ms", 0.0, 30.0, 0.0, 0.1, "Longer stretches are left alone. 0 uses the length that fits the kind."),
    Control::linear("focus_lo_hz", "Repair from", "Hz", 0.0, 20000.0, 0.0, 1.0, "Only change what lies above this frequency. 0 uses what fits the kind: mouth noises start at 1000 Hz."),
    Control::linear("focus_hi_hz", "Repair to", "Hz", 100.0, 24000.0, 24000.0, 1.0, "Only change what lies below this frequency."),
];

pub const REPAIR: Repair = Repair {
    kind: "clicks",
    label: "Clicks and mouth noises",
    help: "Finds short faults and rebuilds them from the sound on both sides.",
    controls: CONTROLS,
    lists: &["skip", "only"],
    reference: false,
    find,
    run,
};

const ORDER: usize = 32;
const BLOCK: usize = 2048;
const MARGIN: usize = 1024;
const LEVEL: usize = 256;

struct Settings {
    threshold: f64,
    max_len: usize,
    join: usize,
    /// How close to the fault's size a neighbour must be to count as a pulse.
    pulse: f64,
    /// How far above the threshold a stretch must reach to be kept out of the
    /// models, or 0 to fit them to everything. Dense crackle would take the
    /// signal with it, so its models see all of it.
    refit: f64,
    /// The highest order of the model a fault is filled with. Long models of a
    /// steady tone fill a long hole badly; mouth noises on a voice need them.
    order: usize,
}

/// How many times the typical prediction error a fault must reach.
fn threshold_of(sensitivity: f64) -> f64 {
    16.0 - sensitivity
}

fn settings(p: &Params) -> Settings {
    let kind = p.choice("kind");
    let (max_ms, join, shift) = match kind {
        "crackle" => (0.6, 4, -3.0),
        "mouth" => (16.0, 24, 0.0),
        _ => (4.0, 16, 0.0),
    };
    let max_ms = match p.num("max_ms") {
        x if x > 0.0 => x,
        _ => max_ms,
    };
    Settings {
        threshold: threshold_of(p.num("sensitivity")) + shift,
        max_len: (max_ms * 1e-3 * RATE) as usize,
        join,
        pulse: if kind == "crackle" { 0.7 } else { 0.4 },
        refit: match kind {
            "crackle" => 0.0,
            "mouth" => 1.0,
            _ => 2.0,
        },
        order: if kind == "mouth" { 400 } else { 128 },
    }
}

/// Forward prediction error and the smaller of the forward and backward errors,
/// under one model for each block fitted to `fit`. The models are returned too.
fn residuals(x: &[f64], fit: &[f64]) -> (Vec<f64>, Vec<f64>, Vec<Vec<f64>>) {
    let len = x.len();
    let mut ef = vec![0.0; len];
    let mut both = vec![0.0; len];
    let mut models = Vec::new();
    let mut start = 0;
    while start < len {
        let end = (start + BLOCK).min(len);
        let from = start.saturating_sub(MARGIN);
        let to = (end + MARGIN).min(len);
        let a = ar::burg(&fit[from..to], ORDER);
        for i in start..end {
            let (mut f, mut b) = (0.0, 0.0);
            let have_past = i + 1 >= a.len();
            let have_future = i + a.len() <= len;
            for (k, &c) in a.iter().enumerate() {
                if have_past {
                    f += c * x[i - k];
                }
                if have_future {
                    b += c * x[i + k];
                }
            }
            ef[i] = if have_past { f } else { b };
            both[i] = match (have_past, have_future) {
                (true, true) => f.abs().min(b.abs()),
                (true, false) => f.abs(),
                _ => b.abs(),
            };
        }
        models.push(a);
        start = end;
    }
    (ef, both, models)
}

/// The signal with every stretch the first models can't predict bridged by a
/// straight line, so that the faults don't shape the models that look for them.
fn bridged(x: &[f64], both: &[f64], level: &[f64], k: f64, floor: f64) -> Vec<f64> {
    let len = x.len();
    let mut y = x.to_vec();
    let mut i = 0;
    while i < len {
        if both[i] <= (k * level[i]).max(floor) {
            i += 1;
            continue;
        }
        let a = i.saturating_sub(2);
        let mut b = i + 1;
        let mut j = b;
        while j < len && j < b + 16 {
            if both[j] > (k * level[j]).max(floor) {
                b = j + 1;
            }
            j += 1;
        }
        i = b;
        let b = (b + 2).min(len);
        let (l, r) = (if a > 0 { x[a - 1] } else { 0.0 }, if b < len { x[b] } else { 0.0 });
        for (n, s) in (a..b).enumerate() {
            y[s] = l + (r - l) * (n + 1) as f64 / (b - a + 1) as f64;
        }
    }
    y
}

/// The typical size of the prediction error around every sample.
fn scale(ef: &[f64]) -> Vec<f64> {
    let blocks: Vec<f64> = ef
        .chunks(LEVEL)
        .map(|c| {
            let mut v: Vec<f64> = c.iter().map(|x| x.abs()).collect();
            v.sort_by(|a, b| a.total_cmp(b));
            v[v.len() / 2]
        })
        .collect();
    let around: Vec<f64> = (0..blocks.len())
        .map(|i| {
            let mut v: Vec<f64> = blocks[i.saturating_sub(3)..(i + 4).min(blocks.len())].to_vec();
            v.sort_by(|a, b| a.total_cmp(b));
            v[v.len() / 2]
        })
        .collect();
    (0..ef.len()).map(|i| around[i / LEVEL]).collect()
}

/// The median size of the samples, which a few spikes don't move.
fn typical(x: &[f64]) -> f64 {
    let mut v: Vec<f64> = x.iter().map(|x| x.abs()).collect();
    v.sort_by(|a, b| a.total_cmp(b));
    v.get(v.len() / 2).copied().unwrap_or(0.0)
}

fn channel(x: &[f64], set: &Settings) -> Vec<Mark> {
    let len = x.len();
    if len < 4 * ORDER {
        return Vec::new();
    }
    // About -70 dBFS: nothing quieter is worth a change.
    let floor = 3e-4;
    let (mut ef, mut both, mut models) = residuals(x, x);
    if set.refit > 0.0 {
        let fit = bridged(x, &both, &scale(&ef), set.refit * set.threshold, floor);
        (ef, both, models) = residuals(x, &fit);
    }
    let level = scale(&ef);
    let over = |i: usize, k: f64| both[i] > (k * level[i]).max(floor);
    let mut found: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    while i < len {
        if !over(i, set.threshold) {
            i += 1;
            continue;
        }
        let a = i;
        let mut b = i + 1;
        let mut j = b;
        while j < len && j < b + set.join {
            if over(j, set.threshold) {
                b = j + 1;
            }
            j += 1;
        }
        found.push((a, b));
        i = b;
    }
    let mut marks = Vec::new();
    for (mut a, mut b) in found {
        let mut spread = 0;
        while a > 0 && spread < 8 && over(a - 1, 0.35 * set.threshold) {
            a -= 1;
            spread += 1;
        }
        spread = 0;
        while b < len && spread < 8 && over(b, 0.35 * set.threshold) {
            b += 1;
            spread += 1;
        }
        a = a.saturating_sub(1);
        b = (b + 1).min(len);
        if b - a > set.max_len + 8 {
            continue;
        }
        let peak = (a..b).map(|i| ef[i].abs()).fold(0.0, f64::max);
        // A note that starts stays loud afterwards; a click does not. The stretch
        // further back catches a click finder looking just after the start.
        let tail = (b + ORDER).min(len);
        let after = (tail + 720).min(len);
        let lead = a.saturating_sub(1);
        let near = a.saturating_sub(720)..lead;
        let far = a.saturating_sub(2160)..a.saturating_sub(720);
        if a > 2400 {
            // Medians, so that a second fault nearby doesn't read as a note. One model
            // for before and after: blocks' models differ by more than a note does.
            let model = &models[a / BLOCK];
            let errors = |range: core::ops::Range<usize>| -> Vec<f64> { range.map(|i| model.iter().enumerate().map(|(k, &c)| c * x[i - k]).sum::<f64>()).collect() };
            let louder = |near: &[f64], far: &[f64], tail: &[f64]| typical(tail) > 2.2 * typical(near).min(typical(far)) + floor;
            if louder(&errors(near.clone()), &errors(far.clone()), &errors(tail..after)) || louder(&x[near.clone()], &x[far.clone()], &x[tail..after]) {
                continue;
            }
        }
        // A voice's own pulses come at an even spacing on both sides.
        {
            let big = |i: &usize| ef[*i].abs() > set.pulse * peak;
            let left: Vec<usize> = (a.saturating_sub(1600)..a.saturating_sub(64)).rev().filter(big).map(|i| a - i).collect();
            let right: Vec<usize> = ((b + 64).min(len)..(b + 1600).min(len)).filter(big).map(|i| i - a).collect();
            let near_to = |x: usize, y: usize| (x as f64 - y as f64).abs() < 0.05 * x.max(y) as f64;
            // Where a phrase starts or ends there are pulses on one side only.
            let has = |side: &[usize], at: usize| side.iter().any(|&x| (x as f64 - at as f64).abs() < 0.02 * at as f64);
            let repeats = |side: &[usize]| side.iter().any(|&l| l > 96 && l < 500 && has(side, 2 * l) && has(side, 3 * l));
            if left.iter().any(|&l| right.iter().any(|&r| near_to(l, r))) || repeats(&left) || repeats(&right) {
                continue;
            }
        }
        let strength = (a..b).map(|i| both[i] / level[i].max(floor / set.threshold)).fold(0.0, f64::max);
        match marks.last_mut() {
            // Widened marks may run into each other.
            Some(Mark { b: end, strength: most, .. }) if a <= *end => {
                *end = b.max(*end);
                *most = most.max(strength);
            }
            _ => marks.push(Mark { a, b, strength, channels: 1 }),
        }
    }
    marks
}

fn detect(audio: &Audio, p: &Params) -> Result<Vec<Vec<Mark>>, String> {
    let set = settings(p);
    let chosen = p.chosen()?;
    Ok((0..audio.work())
        .map(|c| {
            let x: Vec<f64> = audio.ch[c].iter().map(|&v| v as f64).collect();
            let mut marks = channel(&x, &set);
            marks.retain(|m| chosen(m.a, m.b));
            for m in &mut marks {
                m.channels = if audio.mono { 3 } else { 1 << c };
            }
            marks
        })
        .collect())
}

/// Marks of both channels as one list, overlapping ones joined.
pub fn joined(channels: &[Vec<Mark>]) -> Vec<Mark> {
    let mut all: Vec<Mark> = channels.iter().flatten().copied().collect();
    all.sort_by_key(|m| (m.a, m.b));
    let mut out: Vec<Mark> = Vec::new();
    for m in all {
        match out.last_mut() {
            Some(last) if m.a <= last.b => {
                last.b = last.b.max(m.b);
                last.strength = last.strength.max(m.strength);
                last.channels |= m.channels;
            }
            _ => out.push(m),
        }
    }
    out
}

fn find(audio: &Audio, p: &Params) -> Result<Report, String> {
    Ok(Report { marks: joined(&detect(audio, p)?), info: Vec::new() })
}

/// A straight line across a fault, so that it doesn't shape the model fitted over it.
fn bridge(y: &mut [f64], a: usize, b: usize) {
    let (l, r) = (if a > 0 { y[a - 1] } else { 0.0 }, if b < y.len() { y[b] } else { 0.0 });
    for (k, s) in (a..b).enumerate() {
        y[s] = l + (r - l) * (k + 1) as f64 / (b - a + 1) as f64;
    }
}

/// Rebuild every mark of one channel.
pub fn fill_marks(x: &mut [f64], marks: &[Mark], most: usize) {
    let len = x.len();
    let mut i = 0;
    while i < marks.len() {
        let mut j = i + 1;
        while j < marks.len() && marks[j].a < marks[j - 1].b + 2 * ORDER {
            j += 1;
        }
        let group = &marks[i..j];
        let longest = group.iter().map(|m| m.b - m.a).max().unwrap_or(1);
        let order = (3 * longest).clamp(ORDER, most);
        let reach = 2048.max(6 * longest);
        let from = group[0].a.saturating_sub(reach);
        let to = (group[group.len() - 1].b + reach).min(len);
        let mut missing = Vec::new();
        let mut y = x[from..to].to_vec();
        for m in group {
            missing.extend(m.a - from..m.b - from);
        }
        // The model sees neither these faults nor the ones still to be rebuilt nearby.
        let mut fit = y.clone();
        for m in marks[i..].iter().take_while(|m| m.a < to) {
            bridge(&mut fit, m.a - from, m.b.min(to) - from);
        }
        for _ in 0..2 {
            let a = ar::burg(&fit, order);
            ar::fill(&mut y, &missing, &a);
            for &s in &missing {
                fit[s] = y[s];
            }
        }
        for &s in &missing {
            x[from + s] = y[s];
        }
        i = j;
    }
}

/// A second order Butterworth section run forwards and backwards, so it moves nothing in time.
pub fn both_ways(x: &mut [f64], hz: f64, high: bool) {
    let w = crate::math::tan(PI * (hz / RATE).min(0.49));
    let k = core::f64::consts::SQRT_2 * w;
    let norm = 1.0 / (1.0 + k + w * w);
    let (b0, b1, b2) = if high { (norm, -2.0 * norm, norm) } else { (w * w * norm, 2.0 * w * w * norm, w * w * norm) };
    let (a1, a2) = (2.0 * (w * w - 1.0) * norm, (1.0 - k + w * w) * norm);
    for pass in 0..2 {
        let (mut s1, mut s2) = (0.0, 0.0);
        let len = x.len();
        for n in 0..len {
            let i = if pass == 0 { n } else { len - 1 - n };
            let input = x[i];
            let out = b0 * input + s1;
            s1 = b1 * input - a1 * out + s2;
            s2 = b2 * input - a2 * out;
            x[i] = crate::math::flush(out);
        }
    }
}

fn run(audio: &mut Audio, p: &Params) -> Result<Report, String> {
    let per_channel = detect(audio, p)?;
    let lo = match p.num("focus_lo_hz") {
        x if x > 0.0 => x,
        _ if p.choice("kind") == "mouth" => 1000.0,
        _ => 0.0,
    };
    let hi = p.num("focus_hi_hz");
    for (c, marks) in per_channel.iter().enumerate() {
        let dry: Vec<f64> = audio.ch[c].iter().map(|&v| v as f64).collect();
        let mut wet = dry.clone();
        fill_marks(&mut wet, marks, settings(p).order);
        if lo > 0.0 || hi < 24000.0 {
            let mut change: Vec<f64> = dry.iter().zip(&wet).map(|(d, w)| d - w).collect();
            if lo > 0.0 {
                both_ways(&mut change, lo, true);
            }
            if hi < 24000.0 {
                both_ways(&mut change, hi, false);
            }
            wet = dry.iter().zip(&change).map(|(d, c)| d - c).collect();
        }
        for (out, v) in audio.ch[c].iter_mut().zip(&wet) {
            *out = *v as f32;
        }
    }
    let marks = joined(&per_channel);
    Ok(Report { info: vec![("repaired", n(marks.len() as f64))], marks })
}
