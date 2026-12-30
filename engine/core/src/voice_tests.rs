//! Pitch, timing and harmony checks on a made-up voice whose pitch and formants
//! are known. Every check also runs once against a planted fake it has to fail.

use super::*;
use crate::math::{cos, sin, sqrt, PI};
use crate::pitch::{analyze, midi_of};

const SR: f64 = 48000.0;
const FORMANTS: [(f64, f64); 3] = [(700.0, 90.0), (1220.0, 110.0), (2600.0, 170.0)];

/// A sung vowel: glottal pulses at the given pitch through three resonators.
/// `midi(t)` is NaN where nothing is sung.
fn voice(seconds: f64, midi: impl Fn(f64) -> f64, level: impl Fn(f64) -> f64) -> Vec<f32> {
    let n = (seconds * SR) as usize;
    let mut source = vec![0.0f64; n];
    let mut phase = 0.0f64;
    for (i, out) in source.iter_mut().enumerate() {
        let t = i as f64 / SR;
        let m = midi(t);
        if m.is_nan() {
            phase = 0.0;
            continue;
        }
        let hz = crate::pitch::hz_of(m);
        phase += hz / SR;
        if phase >= 1.0 {
            phase -= 1.0;
        }
        // Rosenberg's pulse: opens slowly, closes fast.
        let open = 0.6;
        let g = if phase < 0.4 { 0.5 - 0.5 * cos(PI * phase / 0.4) } else if phase < open { cos(PI * (phase - 0.4) / (2.0 * (open - 0.4))) } else { 0.0 };
        *out = g * level(t);
    }
    // The radiated sound is the change of the flow.
    let mut last = 0.0;
    for v in source.iter_mut() {
        let now = *v;
        *v = now - last;
        last = now;
    }
    for (hz, width) in FORMANTS {
        let r = crate::math::exp(-PI * width / SR);
        let (a1, a2) = (2.0 * r * cos(2.0 * PI * hz / SR), -r * r);
        let (mut y1, mut y2) = (0.0, 0.0);
        let gain = 1.0 - a1 - a2;
        for v in source.iter_mut() {
            let y = gain * *v + a1 * y1 + a2 * y2;
            y2 = y1;
            y1 = y;
            *v = y;
        }
    }
    let peak = source.iter().fold(0.0f64, |m, v| m.max(v.abs())).max(1e-9);
    source.iter().map(|v| (v * 0.5 / peak) as f32).collect()
}

fn stereo(mono: &[f32]) -> Vec<f32> {
    mono.iter().flat_map(|&v| [v, v]).collect()
}

fn left(stereo: &[f32]) -> Vec<f32> {
    stereo.iter().step_by(2).copied().collect()
}

/// Notes of the given length with a silence between them.
fn melody(notes: &'static [f64], each: f64, gap: f64) -> Vec<f32> {
    let step = each + gap;
    voice(notes.len() as f64 * step + gap, move |t| {
        let t = t - gap;
        let k = (t / step).floor();
        if t < 0.0 || k as usize >= notes.len() || t - k * step >= each { f64::NAN } else { notes[k as usize] }
    }, move |t| {
        let t = (t - gap).rem_euclid(step);
        (t / 0.02).min(1.0).min((each - t).max(0.0) / 0.03).max(0.0)
    })
}

/// The fundamental of a steady stretch, found on its own without the tracker:
/// the strongest point of the spectrum near the expected pitch.
fn fundamental(x: &[f32], from: f64, to: f64, near_midi: f64) -> f64 {
    let x = &x[(from * SR) as usize..(to * SR) as usize];
    let n = x.len() as f64;
    let power = |hz: f64| {
        let (mut re, mut im) = (0.0, 0.0);
        for (i, v) in x.iter().enumerate() {
            let w = 0.5 - 0.5 * cos(2.0 * PI * i as f64 / n);
            let a = 2.0 * PI * hz * i as f64 / SR;
            re += *v as f64 * w * cos(a);
            im += *v as f64 * w * sin(a);
        }
        re * re + im * im
    };
    let near = crate::pitch::hz_of(near_midi);
    let step = 0.25;
    let mut best = (0.0, near);
    let mut hz = near * 0.95;
    while hz <= near * 1.05 {
        let p = power(hz);
        if p > best.0 {
            best = (p, hz);
        }
        hz += step;
    }
    let (a, b, c) = (power(best.1 - step), best.0, power(best.1 + step));
    let shift = 0.5 * (a - c) / (a - 2.0 * b + c);
    midi_of(best.1 + shift * step)
}

/// The formant peaks of a stretch by linear prediction.
fn formants(x: &[f32], from: f64, to: f64) -> Vec<f64> {
    let x = &x[(from * SR) as usize..(to * SR) as usize];
    // Down to 9.6 kHz, so the model spends its poles on the formants.
    let low: Vec<f64> = x.chunks(5).map(|c| c.iter().map(|&v| v as f64).sum::<f64>() / c.len() as f64).collect();
    let n = low.len();
    let emphasised: Vec<f64> = (1..n).map(|i| (low[i] - 0.95 * low[i - 1]) * (0.5 - 0.5 * cos(2.0 * PI * i as f64 / n as f64))).collect();
    const ORDER: usize = 12;
    let r: Vec<f64> = (0..=ORDER).map(|k| (k..emphasised.len()).map(|i| emphasised[i] * emphasised[i - k]).sum()).collect();
    let mut a = [0.0f64; ORDER + 1];
    a[0] = 1.0;
    let mut error = r[0];
    for i in 1..=ORDER {
        let k = -(0..i).map(|j| a[j] * r[i - j]).sum::<f64>() / error;
        let before = a;
        for j in 1..=i {
            a[j] = before[j] + k * before[i - j];
        }
        error *= 1.0 - k * k;
    }
    let response = |hz: f64| {
        let (mut re, mut im) = (0.0, 0.0);
        for (j, c) in a.iter().enumerate() {
            let w = 2.0 * PI * hz * j as f64 / 9600.0;
            re += c * cos(w);
            im += c * sin(w);
        }
        -(re * re + im * im)
    };
    let mut peaks = Vec::new();
    let mut hz = 200.0;
    while hz < 3500.0 {
        if response(hz) > response(hz - 10.0) && response(hz) >= response(hz + 10.0) {
            peaks.push(hz);
        }
        hz += 10.0;
    }
    peaks
}

/// The naive way: play the recording faster or slower.
fn resample(x: &[f32], ratio: f64) -> Vec<f32> {
    (0..(x.len() as f64 / ratio) as usize).map(|i| read(x, i as f64 * ratio) as f32).collect()
}

fn sing_with(x: &[f32], voice: Voice) -> Vec<f32> {
    let st = stereo(x);
    render(&st, &analyze(x), &voice)
}

fn note_edits(x: &[f32]) -> Vec<NoteEdit> {
    analyze(x).notes.iter().map(|n| NoteEdit { a: n.a as f64, b: n.b as f64, pitch: n.pitch, ..Default::default() }).collect()
}

// --- analysis ---

fn check_tracking(estimate: impl Fn(&[f32]) -> Vec<f64>) -> Result<f64, String> {
    let mut worst = 0.0f64;
    for midi in [40.3, 48.0, 55.55, 62.25, 69.0, 76.7, 81.4] {
        let x = voice(0.6, |_| midi, |_| 1.0);
        let got = estimate(&x);
        for f in 20..100 {
            let cents = (got[f] - midi).abs() * 100.0;
            if !(cents <= 5.0) {
                return Err(format!("{midi}: frame {f} reads {}", got[f]));
            }
            worst = worst.max(cents);
        }
    }
    Ok(worst)
}

#[test]
fn pitch_is_found_within_five_cents() {
    let worst = check_tracking(|x| analyze(x).midi).unwrap();
    println!("worst tracking error {worst:.2} cents");
    // The planted fake: a tracker that only knows semitones.
    assert!(check_tracking(|x| analyze(x).midi.iter().map(|m| m.round()).collect()).is_err());
}

const TUNE: [f64; 5] = [60.0, 62.0, 64.0, 64.0, 67.3];

fn check_notes(notes: &[crate::pitch::Note]) -> Result<(), String> {
    if notes.len() != TUNE.len() {
        return Err(format!("{} notes: {:?}", notes.len(), notes.iter().map(|n| n.pitch).collect::<Vec<_>>()));
    }
    for (n, want) in notes.iter().zip(TUNE) {
        if (n.pitch - want).abs() > 0.1 {
            return Err(format!("a {want} reads {}", n.pitch));
        }
    }
    Ok(())
}

#[test]
fn separate_and_legato_notes_are_found() {
    check_notes(&analyze(&melody(&TUNE, 0.45, 0.08)).notes).unwrap();
    // Legato: no silence between them, so the repeated E is struck by a dip in level.
    let legato = voice(2.25, |t| TUNE[((t / 0.45) as usize).min(4)], |t| {
        let at = t % 0.45;
        if (1.35..1.8).contains(&t) && at < 0.05 { 0.05 + 0.95 * at / 0.05 } else if (1.3..1.35).contains(&t) { 0.05 + 0.95 * (1.35 - t) / 0.05 } else { 1.0 }
    });
    let n = analyze(&legato).notes;
    check_notes(&n).unwrap_or_else(|e| panic!("{e} {n:?}"));
    // The planted fake: one note for everything that is voiced.
    let all = analyze(&legato);
    assert!(check_notes(&[crate::pitch::Note { a: 0, b: legato.len(), pitch: crate::pitch::median(&all.midi) }]).is_err());
}

#[test]
fn vibrato_stays_one_note() {
    let x = voice(2.0, |t| 64.0 + 0.7 * sin(2.0 * PI * 5.5 * t), |_| 1.0);
    let notes = analyze(&x).notes;
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!((notes[0].pitch - 64.0).abs() < 0.1, "{}", notes[0].pitch);
    // The planted fake: one note per semitone the frames round to.
    let midi = analyze(&x).midi;
    let changes = midi.windows(2).filter(|w| w[0].round() != w[1].round()).count();
    assert!(changes > 5);
}

/// A voice that starts creaky: every other pulse is weak for a tenth of a second,
/// so the period doubles and the pitch reads an octave low.
fn creaky() -> Vec<f32> {
    let hz = crate::pitch::hz_of(53.0);
    voice(1.0, |_| 53.0, move |t| if t < 0.1 && ((t * hz) as usize) % 2 == 1 { 0.3 } else { 1.0 })
}

#[test]
fn a_creaky_start_and_a_short_burst_are_not_notes_of_their_own() {
    let x = creaky();
    let heard = analyze(&x);
    // The planted fact: the tracker does read the start an octave low.
    assert!((heard.midi[12] - 41.0).abs() < 0.3, "{}", heard.midi[12]);
    assert_eq!(heard.notes.len(), 1, "{:?}", heard.notes);
    assert!((heard.notes[0].pitch - 53.0).abs() < 0.1 && heard.notes[0].a < 2400, "{:?}", heard.notes);
    // A click of pitched noise well away from the singing, then the note.
    let burst = voice(1.2, |t| if t < 0.05 { 79.0 } else if t < 0.3 { f64::NAN } else { 58.0 }, |t| if t < 0.3 { 0.2 } else { 1.0 });
    let heard = analyze(&burst);
    assert_eq!(heard.notes.len(), 1, "{:?}", heard.notes);
    assert!((heard.notes[0].pitch - 58.0).abs() < 0.1);
    // A short note a fourth away is still a note.
    let short = melody(&[60.0, 65.0], 0.12, 0.08);
    assert_eq!(analyze(&short).notes.len(), 2);
}

#[test]
fn less_vibrato_does_not_drag_a_creaky_start_towards_the_note() {
    let x = creaky();
    let out = left(&sing_with(&x, Voice { tune: Tune { vibrato: 0.0, drift: 0.0, ..Default::default() }, notes: note_edits(&x), ..Default::default() }));
    let (before, after) = (analyze(&x).midi[12], analyze(&out).midi[12]);
    assert!((after - before).abs() < 0.5, "{before} became {after}");
}

// --- resynthesis ---

/// Every sample equal; reports the worst gap and where.
/// One ring of a resonance per period, sitting on the second harmonic, so the
/// fundamental is weak and easy to cancel. `stray` puts a click that far into the
/// first period, which is where the first pitch mark is looked for.
fn rings(period: usize, stray: Option<f64>) -> Vec<f32> {
    let (n, tau) = (SR as usize, 160.0);
    let ring = 2.0 * SR / 170.0;
    let mut x = vec![0.0f64; n];
    for start in (0..n).step_by(period) {
        for u in 0..(10.0 * tau) as usize {
            if let Some(v) = x.get_mut(start + u) {
                *v += crate::math::exp(-(u as f64) / tau) * sin(2.0 * PI * ring * u as f64 / SR);
            }
        }
    }
    let peak = x.iter().fold(0.0f64, |m, v| m.max(v.abs()));
    let mut x: Vec<f32> = x.iter().map(|v| (v * 0.25 / peak) as f32).collect();
    if let Some(at) = stray {
        x[(at * period as f64) as usize] = 0.6;
    }
    x
}

/// The fundamental against the second harmonic, in dB.
fn balance(x: &[f32], hz: f64) -> f64 {
    let x = &x[(0.3 * SR) as usize..(0.7 * SR) as usize];
    let power = |hz: f64| {
        let (mut re, mut im) = (0.0, 0.0);
        for (i, v) in x.iter().enumerate() {
            let w = 0.5 - 0.5 * cos(2.0 * PI * i as f64 / x.len() as f64);
            let a = 2.0 * PI * hz * i as f64 / SR;
            re += *v as f64 * w * cos(a);
            im += *v as f64 * w * sin(a);
        }
        re * re + im * im
    };
    10.0 * crate::math::log10(power(hz) / power(2.0 * hz))
}

fn check_balance(got: f64, want: f64) -> Result<(), String> {
    if (got - want).abs() > 4.0 { Err(format!("the fundamental stands {got:.1} dB against the harmonic above, wanted {want:.1}")) } else { Ok(()) }
}

#[test]
fn a_shift_keeps_the_fundamental_wherever_the_first_mark_fell() {
    // The same ring at the new period is what a shift that keeps the formants should give.
    let (from, to) = (170usize, 151usize);
    let ideal = balance(&rings(to, None), SR / to as f64);
    let tune = Tune { transpose: 12.0 * crate::math::log10(from as f64 / to as f64) / crate::math::log10(2.0), ..Default::default() };
    for stray in [None, Some(0.5), Some(0.75)] {
        let out = left(&sing_with(&rings(from, stray), Voice { tune: tune.clone(), ..Default::default() }));
        check_balance(balance(&out, SR / to as f64), ideal).unwrap_or_else(|e| panic!("stray {stray:?}: {e}"));
    }
    // The planted fake: grains cut where the click fell came out 9 dB short.
    assert!(check_balance(ideal - 9.0, ideal).is_err());
}

fn check_same(a: &[f32], b: &[f32]) -> Result<(), String> {
    if a.len() != b.len() {
        return Err(format!("lengths {} and {}", a.len(), b.len()));
    }
    let (gap, at) = a.iter().zip(b).enumerate().fold((0.0f32, 0), |m, (i, (x, y))| if (x - y).abs() > m.0 { ((x - y).abs(), i) } else { m });
    if gap > 0.0 { Err(format!("differs by {gap} at sample {at}")) } else { Ok(()) }
}

#[test]
fn a_neutral_voice_leaves_every_sample() {
    let x = melody(&TUNE, 0.45, 0.08);
    check_same(&sing_with(&x, Voice::default()), &stereo(&x)).unwrap();
    // The planted fake: a change too small to hear in one note still moves samples.
    let near = Voice { tune: Tune { transpose: 0.02, ..Default::default() }, ..Default::default() };
    assert!(check_same(&sing_with(&x, near), &stereo(&x)).is_err());
}

fn check_moved(out: &[f32], want: f64) -> Result<f64, String> {
    let sung = crate::pitch::median(&analyze(&out[(0.66 * SR) as usize..(0.96 * SR) as usize]).midi);
    if (sung - want).abs() > 0.1 {
        return Err(format!("wanted {want}, the tracker hears {sung}"));
    }
    let got = fundamental(out, 0.66, 0.96, want);
    let cents = (got - want).abs() * 100.0;
    if cents > 5.0 { Err(format!("wanted {want}, sings {got}")) } else { Ok(cents) }
}

#[test]
fn a_moved_note_sings_the_new_pitch_and_the_others_stay_bit_exact() {
    let x = melody(&TUNE, 0.45, 0.08);
    for target in [57.0, 61.0, 65.5, 69.0] {
        let mut notes = note_edits(&x);
        notes[1].to = Some(target);
        let out = left(&sing_with(&x, Voice { notes: notes.clone(), ..Default::default() }));
        let cents = check_moved(&out, target).unwrap();
        println!("moved to {target}: {cents:.2} cents off");
        // Nothing outside the note and its 30 ms surroundings may change at all.
        let (lo, hi) = (notes[1].a as usize - 1440, notes[1].b as usize + 1440);
        check_same(&out[..lo], &x[..lo]).unwrap();
        check_same(&out[hi..], &x[hi..]).unwrap();
    }
    // The planted fake: the untouched recording does not sing the new note.
    assert!(check_moved(&x, 65.5).is_err());
}

fn check_formants(out: &[f32], from: f64, to: f64) -> Result<(), String> {
    let got = formants(out, from, to);
    for (want, _) in &FORMANTS[..2] {
        if !got.iter().any(|f| (f / want - 1.0).abs() < 0.07) {
            return Err(format!("no formant near {want} Hz, found {got:?}"));
        }
    }
    Ok(())
}

#[test]
fn formants_stay_when_the_pitch_moves_and_move_when_asked() {
    let x = voice(1.0, |_| 43.0, |_| 1.0);
    check_formants(&x, 0.3, 0.7).unwrap();
    for up in [5.0, -4.0] {
        let out = left(&sing_with(&x, Voice { tune: Tune { transpose: up, ..Default::default() }, ..Default::default() }));
        assert!((fundamental(&out, 0.3, 0.7, 43.0 + up) - 43.0 - up).abs() < 0.05);
        check_formants(&out, 0.3, 0.7).unwrap();
        // The planted fake: playing faster moves the formants with the pitch.
        let fast = resample(&x, crate::math::pow(2.0, up / 12.0));
        assert!(check_formants(&fast, 0.2, 0.5).is_err(), "resampled formants {:?}", formants(&fast, 0.2, 0.5));
    }
    let shifted = left(&sing_with(&x, Voice { tune: Tune { formant: 4.0, ..Default::default() }, ..Default::default() }));
    assert!((fundamental(&shifted, 0.3, 0.7, 43.0) - 43.0).abs() < 0.05, "a formant change moved the pitch");
    assert!(check_formants(&shifted, 0.3, 0.7).is_err());
}

fn check_stretched(out: &[f32], factor: f64, len: usize, midi: f64) -> Result<(), String> {
    let want = (len as f64 * factor).round() as usize;
    if out.len() != want {
        return Err(format!("{} samples, wanted {want}", out.len()));
    }
    // The spectrum alone can't tell an octave, so the tracker has to agree too.
    let a = analyze(out);
    let sung = crate::pitch::median(&a.midi);
    if (sung - midi).abs() > 0.1 {
        return Err(format!("sings {sung} instead of {midi}"));
    }
    let got = fundamental(out, 0.3 * factor, 0.7 * factor, midi);
    if (got - midi).abs() > 0.05 { Err(format!("pitch {got} instead of {midi}")) } else { Ok(()) }
}

#[test]
fn stretching_changes_length_and_not_pitch() {
    let x = voice(1.0, |_| 57.0, |_| 1.0);
    for factor in [0.5, 0.8, 1.5, 2.0] {
        let out = left(&sing_with(&x, Voice { stretch: factor, ..Default::default() }));
        check_stretched(&out, factor, x.len(), 57.0).unwrap();
        // The planted fake: a speed change keeps neither.
        assert!(check_stretched(&resample(&x, 1.0 / factor), factor, x.len(), 57.0).is_err());
    }
}

/// Where the sound starts after a silence.
fn onset(x: &[f32], after: f64) -> f64 {
    let from = (after * SR) as usize;
    let at = x[from..].iter().position(|v| v.abs() > 0.05).unwrap_or(x.len() - from) + from;
    at as f64 / SR
}

#[test]
fn a_note_moved_in_time_starts_where_it_was_put() {
    let x = melody(&[60.0, 62.0, 64.0], 0.4, 0.15);
    let mut notes = note_edits(&x);
    notes[1].new_a = Some(notes[1].a - 0.08 * SR);
    notes[1].new_b = Some(notes[1].b - 0.08 * SR);
    let before = onset(&x, 0.62);
    let out = left(&sing_with(&x, Voice { notes, ..Default::default() }));
    assert_eq!(out.len(), x.len());
    let after = onset(&out, 0.55);
    assert!((before - after - 0.08).abs() < 0.015, "moved from {before} to {after}");
    // The third note is where it was.
    assert!((onset(&out, 1.2) - onset(&x, 1.2)).abs() < 0.015);
}

/// The largest step between neighbouring samples near an edge, against the
/// largest the untouched singing makes anywhere.
fn check_clicks(out: &[f32], x: &[f32]) -> Result<f64, String> {
    let steps = |s: &[f32]| s.windows(2).fold(0.0f32, |m, w| m.max((w[1] - w[0]).abs()));
    let ratio = (steps(out) / steps(x)) as f64;
    if ratio > 1.6 { Err(format!("a step {ratio:.1} times the largest sung one")) } else { Ok(ratio) }
}

#[test]
fn edits_leave_no_click() {
    let x = voice(2.0, |t| if t < 1.0 { 60.0 } else { 62.0 }, |_| 1.0);
    let mut notes = note_edits(&x);
    assert_eq!(notes.len(), 2, "{notes:?}");
    notes[1].to = Some(64.0);
    let out = left(&sing_with(&x, Voice { notes, ..Default::default() }));
    println!("largest step ratio {:.2}", check_clicks(&out, &x).unwrap());
    // The planted fake: cutting over to another waveform without a fade.
    let other = voice(2.0, |_| 64.0, |_| 1.0);
    let mut cut = x.clone();
    let at = (0..x.len()).skip(48000).max_by(|&a, &b| (x[a] - other[a]).abs().total_cmp(&(x[b] - other[b]).abs()).then(b.cmp(&a))).unwrap();
    cut[at..].copy_from_slice(&other[at..]);
    assert!(check_clicks(&cut, &x).is_err());
}

fn spread(x: &[f32]) -> f64 {
    let a = analyze(x);
    let v: Vec<f64> = a.midi[60..340].iter().copied().filter(|m| !m.is_nan()).collect();
    let mean = v.iter().sum::<f64>() / v.len() as f64;
    sqrt(v.iter().map(|m| (m - mean) * (m - mean)).sum::<f64>() / v.len() as f64)
}

#[test]
fn vibrato_and_drift_are_kept_or_reduced_as_asked() {
    let x = voice(2.0, |t| 60.3 + 0.5 * sin(2.0 * PI * 5.5 * t), |_| 1.0);
    let kept = left(&sing_with(&x, Voice { tune: Tune { amount: 1.0, speed_ms: 0.0, ..Default::default() }, ..Default::default() }));
    let flat = left(&sing_with(&x, Voice { tune: Tune { amount: 1.0, speed_ms: 0.0, vibrato: 0.0, ..Default::default() }, ..Default::default() }));
    let (before, with, without) = (spread(&x), spread(&kept), spread(&flat));
    println!("vibrato spread {before:.3} sung, {with:.3} kept, {without:.3} removed");
    assert!((with / before - 1.0).abs() < 0.1);
    assert!(without < 0.15 * before);
    assert!((fundamental(&flat, 0.5, 1.5, 60.0) - 60.0).abs() < 0.05);
    let half = left(&sing_with(&x, Voice { tune: Tune { vibrato: 0.5, ..Default::default() }, ..Default::default() }));
    assert!((spread(&half) / before - 0.5).abs() < 0.1, "{}", spread(&half) / before);
}

/// Pitch of the frame a given time after the note starts.
fn pitch_at(x: &[f32], t: f64) -> f64 {
    analyze(x).midi[(t * SR / 240.0) as usize]
}

#[test]
fn correction_follows_its_speed_and_amount() {
    let x = voice(1.0, |_| 60.4, |_| 1.0);
    let tuned = |amount, speed_ms| left(&sing_with(&x, Voice { tune: Tune { amount, speed_ms, ..Default::default() }, ..Default::default() }));
    let hard = tuned(1.0, 0.0);
    assert!((pitch_at(&hard, 0.05) - 60.0).abs() < 0.08, "{}", pitch_at(&hard, 0.05));
    let slow = tuned(1.0, 300.0);
    let (early, late) = (pitch_at(&slow, 0.1), pitch_at(&slow, 0.9));
    // One pole, 300 ms: a third of the way after 100 ms, nearly there after 900 ms.
    assert!((early - (60.4 - 0.4 * 0.28)).abs() < 0.08, "{early}");
    assert!((late - 60.02).abs() < 0.05, "{late}");
    assert!((pitch_at(&tuned(0.5, 0.0), 0.5) - 60.2).abs() < 0.05);
}

fn check_third(out: &[f32], lead: &[f32], want: &[f64]) -> Result<(), String> {
    // With the lead muted out of the mix by subtraction, only the voice is left.
    let voice: Vec<f32> = out.iter().zip(lead).map(|(a, b)| a - b).collect();
    for (k, w) in want.iter().enumerate() {
        let from = 0.08 + k as f64 * 0.55 + 0.1;
        let got = fundamental(&voice, from, from + 0.25, *w);
        if (got - w).abs() > 0.1 {
            return Err(format!("note {k} harmonises {got}, wanted {w}"));
        }
    }
    Ok(())
}

#[test]
fn a_third_in_key_follows_the_scale() {
    let x = melody(&[60.0, 62.0, 64.0], 0.47, 0.08);
    let c_major = 0b1010_1011_0101u16;
    let third = Harmony { line: Line::Steps(2), level_db: 0.0, ..Default::default() };
    let v = Voice { tune: Tune { scale: c_major, ..Default::default() }, harmonies: vec![third], ..Default::default() };
    let out = left(&sing_with(&x, v));
    check_third(&out, &x, &[64.0, 65.0, 67.0]).unwrap();
    // The planted fake: the same three or four semitones for every note.
    let fixed = left(&sing_with(&x, Voice { tune: Tune { transpose: 4.0, ..Default::default() }, ..Default::default() }));
    let mixed: Vec<f32> = fixed.iter().zip(&x).map(|(a, b)| a + b).collect();
    assert!(check_third(&mixed, &x, &[64.0, 65.0, 67.0]).is_err());
}

#[test]
fn harmony_notes_from_the_roll_are_sung_and_nothing_between() {
    let x = melody(&[60.0, 62.0], 0.47, 0.08);
    let notes = Line::Notes(vec![(0.08 * SR, 0.55 * SR, 67.0)]);
    let v = Voice { harmonies: vec![Harmony { line: notes, level_db: 0.0, ..Default::default() }], ..Default::default() };
    let out = left(&sing_with(&x, v));
    let voice: Vec<f32> = out.iter().zip(&x).map(|(a, b)| a - b).collect();
    assert!((fundamental(&voice, 0.18, 0.45, 67.0) - 67.0).abs() < 0.1);
    // The second sung note has no harmony note.
    assert!(crate::pitch::rms(&voice[(0.7 * SR) as usize..(1.0 * SR) as usize]) < 1e-4);
}

#[test]
fn a_voice_is_panned_and_delayed_as_set() {
    let x = melody(&[57.0], 0.5, 0.1);
    let st = stereo(&x);
    let h = Harmony { line: Line::Steps(0), level_db: 0.0, pan: 1.0, delay_ms: 20.0, detune_cents: 0.0, ..Default::default() };
    let out = render(&st, &analyze(&x), &Voice { harmonies: vec![h], ..Default::default() });
    let right: Vec<f32> = out.iter().skip(1).step_by(2).copied().collect();
    let voice_l: Vec<f32> = left(&out).iter().zip(&x).map(|(a, b)| a - b).collect();
    assert!(voice_l.iter().all(|v| v.abs() < 1e-6), "hard right leaks left");
    // A unison 20 ms late: the right channel holds the lead plus the shifted copy.
    let late = 960;
    let want: Vec<f32> = (0..x.len()).map(|i| x[i] + if i >= late { x[i - late] * std::f32::consts::SQRT_2 } else { 0.0 }).collect();
    let gap = right.iter().zip(&want).fold(0.0f32, |m, (a, b)| m.max((a - b).abs()));
    assert!(gap < 0.01, "{gap}");
}

/// How far, in cents, what `sings` says is from what the made sound holds, over
/// the middle of each note.
fn check_shown(out: &[f32], shown: &crate::stretch::Sings, midi: &[f64]) -> Result<f64, String> {
    let heard = analyze(&left(out));
    let mut worst = 0.0f64;
    let mut count = 0;
    for &(a, b, _) in &shown.notes {
        for (f, &want) in midi.iter().enumerate() {
            let at = shown.at[f];
            if at < a + 0.08 * SR || at > b - 0.08 * SR || want.is_nan() {
                continue;
            }
            let k = (at / crate::pitch::HOP as f64).round() as usize;
            let Some(&got) = heard.midi.get(k) else { continue };
            if got.is_nan() {
                continue;
            }
            worst = worst.max(100.0 * (got - want).abs());
            count += 1;
        }
    }
    if count < 100 {
        return Err(format!("only {count} frames compared"));
    }
    if worst > 10.0 { Err(format!("shown and sung differ by {worst:.1} cents")) } else { Ok(worst) }
}

#[test]
fn the_curve_shown_is_the_pitch_that_is_sung() {
    let x = melody(&[60.3, 63.6, 57.4], 0.5, 0.15);
    let tune = Tune { amount: 1.0, transpose: 1.0, ..Default::default() };
    let voice = Voice { tune, ..Default::default() };
    let a = analyze(&x);
    let shown = crate::stretch::sings(&a, &voice, x.len());
    let out = sing_with(&x, voice);
    check_shown(&out, &shown, &shown.midi).unwrap();
    // The planted fake: showing the pitch as it was sung before the edit.
    assert!(check_shown(&out, &shown, &a.midi).is_err());
}

/// Three buzzy notes with rests: the frames at a note's edges see half silence.
fn buzz(notes: &[f64]) -> Vec<f32> {
    let (len, gap) = ((0.9 * SR) as usize, (0.1 * SR) as usize);
    let mut out = Vec::new();
    for (k, &midi) in notes.iter().enumerate() {
        if k > 0 {
            out.extend(std::iter::repeat(0.0f32).take(gap));
        }
        let hz = crate::pitch::hz_of(midi);
        for i in 0..len {
            let t = i as f64 / SR;
            let x: f64 = (1..12).map(|h| sin(2.0 * PI * hz * h as f64 * t) / h as f64).sum();
            let env = (t / 0.02).min((0.9 - t) / 0.02).min(1.0).max(0.0);
            out.push((0.2 * x * env) as f32);
        }
    }
    out
}

fn check_edges(midi: &[f64], notes: &[f64]) -> Result<(), String> {
    for (f, &m) in midi.iter().enumerate() {
        if !m.is_nan() && !notes.iter().any(|n| (m - n).abs() < 0.5) {
            return Err(format!("frame {f} reads {m:.2}"));
        }
    }
    Ok(())
}

#[test]
fn a_note_keeps_its_pitch_to_its_edges() {
    let notes = [57.3, 60.0, 63.6];
    let a = analyze(&buzz(&notes));
    assert!(a.midi.iter().filter(|m| !m.is_nan()).count() > 500);
    check_edges(&a.midi, &notes).unwrap();
    // The planted fake: one stray frame at an edge.
    let mut stray = a.midi.clone();
    let last = stray.iter().rposition(|m| !m.is_nan()).unwrap();
    stray[last] += 5.0;
    assert!(check_edges(&stray, &notes).is_err());
}

fn rms_db(x: &[f32], from: f64, to: f64) -> f64 {
    let x = &x[(from * SR) as usize..(to * SR) as usize];
    10.0 * (x.iter().map(|&v| (v as f64) * (v as f64)).sum::<f64>() / x.len() as f64).log10()
}

fn check_loudness(out: &[f32], x: &[f32]) -> Result<f64, String> {
    let mut worst = 0.0f64;
    let mut at = 0.15;
    while at + 0.1 < 0.65 {
        worst = worst.max((rms_db(out, at, at + 0.1) - rms_db(x, at, at + 0.1)).abs());
        at += 0.05;
    }
    if worst > 0.5 { Err(format!("the level moves by {worst:.2} dB")) } else { Ok(worst) }
}

#[test]
fn a_shifted_voice_keeps_its_loudness() {
    let x = melody(&[57.0], 0.7, 0.1);
    for transpose in [-7.0, -3.0, 2.0, 4.0, 7.0] {
        let tune = Tune { transpose, ..Default::default() };
        let out = left(&sing_with(&x, Voice { tune, ..Default::default() }));
        check_loudness(&out, &x).unwrap_or_else(|e| panic!("{transpose}: {e}"));
    }
    // The planted fake: the same voice 2 dB down.
    let low: Vec<f32> = x.iter().map(|v| v * 0.794).collect();
    assert!(check_loudness(&low, &x).is_err());
}

// --- lines drawn over time ---

fn check_pitch_line(out: &[f32]) -> Result<(), String> {
    for (from, to, want) in [(0.3, 0.8, 57.0), (1.7, 2.2, 59.0)] {
        let got = fundamental(out, from, to, want);
        if (got - want).abs() > 0.08 {
            return Err(format!("{from} s sings {got}, wanted {want}"));
        }
    }
    // Half way up the ramp.
    let middle = pitch_at(out, 1.25);
    if (middle - 58.0).abs() > 0.2 {
        return Err(format!("half way reads {middle}"));
    }
    Ok(())
}

#[test]
fn a_drawn_pitch_line_bends_the_voice_over_time() {
    let x = voice(2.5, |_| 57.0, |_| 1.0);
    let pitch_line = vec![(1.0 * SR, 0.0), (1.5 * SR, 2.0)];
    let out = left(&sing_with(&x, Voice { pitch_line, ..Default::default() }));
    assert_eq!(out.len(), x.len());
    check_pitch_line(&out).unwrap();
    // The planted fake: one transpose for the whole take.
    let flat = left(&sing_with(&x, Voice { tune: Tune { transpose: 2.0, ..Default::default() }, ..Default::default() }));
    assert!(check_pitch_line(&flat).is_err());
    // Nothing drawn above or below zero changes no sample.
    let level = left(&sing_with(&x, Voice { pitch_line: vec![(0.0, 0.0), (2.0 * SR, 0.0)], ..Default::default() }));
    check_same(&level, &x).unwrap();
}

fn check_stretch_line(out: &[f32], len: usize, lands: f64) -> Result<(), String> {
    let want = (len as f64 * 1.0) as usize;
    if out.len() <= want {
        return Err(format!("{} samples, no longer than {want}", out.len()));
    }
    let got = onset(out, lands - 0.1);
    if (got - lands).abs() > 0.02 {
        return Err(format!("the third note starts at {got}, wanted {lands}"));
    }
    Ok(())
}

#[test]
fn a_drawn_stretch_line_slows_only_where_it_says() {
    // Notes start at 0.15, 0.70 and 1.25 s; the line doubles the length from 0.62 to 1.18 s.
    let x = melody(&[60.0, 62.0, 64.0], 0.4, 0.15);
    let stretch_line = vec![(0.62 * SR, 1.0), (0.62 * SR + 1.0, 2.0), (1.18 * SR, 2.0), (1.18 * SR + 1.0, 1.0)];
    let out = left(&sing_with(&x, Voice { stretch_line: stretch_line.clone(), ..Default::default() }));
    let want = x.len() + (0.56 * SR) as usize;
    assert!((out.len() as i64 - want as i64).abs() < 100, "{} samples, wanted {want}", out.len());
    let first = onset(&out, 0.05);
    assert!((first - onset(&x, 0.05)).abs() < 0.015, "the first note moved to {first}");
    let third = onset(&x, 1.19) + 0.56;
    check_stretch_line(&out, x.len(), third).unwrap();
    // The stretched note still sings its own pitch.
    let sung = fundamental(&out, 0.95, 1.35, 62.0);
    assert!((sung - 62.0).abs() < 0.08, "{sung}");
    // The planted fake: the same stretch everywhere.
    let all = left(&sing_with(&x, Voice { stretch: out.len() as f64 / x.len() as f64, ..Default::default() }));
    assert!(check_stretch_line(&all, x.len(), third).is_err());
}
