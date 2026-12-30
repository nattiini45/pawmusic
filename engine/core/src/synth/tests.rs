use super::*;
use crate::math::{lin_to_db, PI};

fn synth(json: &str) -> Synth {
    Synth::new(Settings::read(&crate::json::parse(json).unwrap()).unwrap())
}

fn on(at: u32, pitch: u8, velocity: f32, id: u32) -> Event {
    Event { at, channel: 0, pitch, id, change: Change::On { velocity, variation: id } }
}
fn off(at: u32, pitch: u8, id: u32) -> Event {
    Event { at, channel: 0, pitch, id, change: Change::Off }
}
fn control(at: u32, number: u8, value: f32) -> Event {
    Event { at, channel: 0, pitch: number, id: 0, change: Change::Control { number, value } }
}
fn wheel(at: u32, value: f32) -> Event {
    Event { at, channel: 0, pitch: 0, id: 0, change: Change::Wheel(value) }
}

/// Plays events given by their sample from the start, in blocks of `block`; returns the left side.
fn play(s: &mut Synth, events: &[Event], frames: usize, block: usize) -> Vec<f32> {
    let mut out = vec![0.0; 2 * frames];
    let mut sorted = events.to_vec();
    sorted.sort_by_key(|e| e.at);
    for (i, piece) in out.chunks_mut(2 * block).enumerate() {
        let from = (i * block) as u32;
        let to = from + (piece.len() / 2) as u32;
        let now: Vec<Event> = sorted.iter().filter(|e| e.at >= from && e.at < to).map(|e| Event { at: e.at - from, ..*e }).collect();
        s.block(&now, piece);
    }
    assert!(out.iter().all(|x| x.is_finite()));
    out.chunks(2).map(|f| f[0]).collect()
}

/// Energy away from the harmonics of `f0` against all energy, in dB, over a window from `at`.
fn off_harmonics(x: &[f32], at: usize, f0: f64) -> f64 {
    const N: usize = 32768;
    let fft = crate::tools::multiband::crossover::fft::Fft::new(N);
    let (mut re, mut im) = (vec![0.0f32; N], vec![0.0f32; N]);
    // A 7-term Blackman-Harris window keeps a tone's skirt below -160 dB.
    let a = [0.271051400693424, 0.433297939234485, 0.218122999543110, 0.065925446388030, 0.010811742098372, 0.000776584825226, 0.000013887217351];
    for i in 0..N {
        let t = 2.0 * PI * i as f64 / N as f64;
        let w: f64 = a.iter().enumerate().map(|(k, c)| if k % 2 == 0 { *c } else { -*c } * crate::math::cos(k as f64 * t)).sum();
        re[i] = (f64::from(x[at + i]) * w) as f32;
    }
    fft.run(&mut re, &mut im);
    let hz = RATE / N as f64;
    let (mut off, mut all) = (0.0, 0.0);
    for k in 0..N / 2 {
        let f = k as f64 * hz;
        let p = f64::from(re[k]).powi(2) + f64::from(im[k]).powi(2);
        all += p;
        if f > 30.0 && (f - f0 * crate::math::round(f / f0)).abs() > 10.0 * hz {
            off += p;
        }
    }
    10.0 * crate::math::log10(off / all + 1e-30)
}

const NAMES: [&str; 8] = ["sine", "triangle", "square", "saw", "pad", "sub_bass", "pluck", "kit"];

#[test]
fn every_instrument_renders_the_same_samples_in_any_block_size() {
    for name in NAMES {
        let events = [on(0, 57, 100.0, 1), wheel(700, 0.5), control(900, 11, 80.0), on(1001, 64, 60.0, 2), control(1500, 64, 127.0), off(2000, 57, 1), on(2100, 42, 90.0, 3), control(5000, 64, 0.0), off(6000, 64, 2)];
        let json = format!(r#"{{"name": "{name}"}}"#);
        let a = play(&mut synth(&json), &events, 24000, 4096);
        let b = play(&mut synth(&json), &events, 24000, 61);
        assert_eq!(a, b, "{name}");
        assert!(a.iter().any(|x| x.abs() > 0.01), "{name}");
        assert!(a.iter().all(|x| x.abs() < 1.5), "{name}");
    }
}

#[test]
fn a_long_high_note_stays_clean() {
    for (name, pitch) in [("saw", 96), ("square", 84), ("triangle", 108), ("sine", 69)] {
        for tone in ["warm", "full", "clean"] {
            let mut s = synth(&format!(r#"{{"name": "{name}", "params": {{"tone": "{tone}"}}}}"#));
            let x = play(&mut s, &[on(0, pitch, 100.0, 1)], 48000 * 9, 4096);
            for at in [4800, 48000 * 8] {
                let level = off_harmonics(&x, at, hz(pitch));
                assert!(level < -100.0, "{name} {tone} at {at}: {level} dB off the harmonics");
            }
        }
    }
}

#[test]
fn the_pitch_wheel_and_volume_change_at_their_sample_and_not_before() {
    let plain = play(&mut synth(r#"{"name": "saw"}"#), &[on(0, 57, 100.0, 1)], 96000, 4096);
    for change in [wheel(48000, 1.0), control(48000, 11, 32.0), control(48000, 7, 32.0)] {
        let x = play(&mut synth(r#"{"name": "saw"}"#), &[on(0, 57, 100.0, 1), change], 96000, 4096);
        assert_eq!(x[..48000], plain[..48000]);
        assert!(x[48000..48200] != plain[48000..48200]);
    }
    let quiet = play(&mut synth(r#"{"name": "sine"}"#), &[on(0, 57, 100.0, 1), control(48000, 11, 63.5)], 96000, 4096);
    let peak = |x: &[f32]| x.iter().fold(0.0f32, |m, v| m.max(v.abs()));
    // A 3 ms ramp: the old level before it, the new one from 144 samples on.
    assert!((lin_to_db(f64::from(peak(&quiet[48200..52000]) / peak(&quiet[44000..48000]))) + 6.02).abs() < 0.05);
}

#[test]
fn volume_reaches_a_new_value_without_a_step() {
    // The change lands on a peak of the 220 Hz sine.
    let notes = [on(0, 57, 100.0, 1)];
    let plain = play(&mut synth(r#"{"name": "sine"}"#), &notes, 60000, 4096);
    let x = play(&mut synth(r#"{"name": "sine"}"#), &[notes[0], control(48055, 11, 0.0)], 60000, 4096);
    let step = |x: &[f32]| x[48000..48400].windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0f32, f32::max);
    assert!(step(&x) < 1.5 * step(&plain), "{} against {}", step(&x), step(&plain));
    assert!(x[48055 + RAMP as usize..].iter().all(|v| *v == 0.0));
}

#[test]
fn a_wheel_at_rest_after_a_bend_is_exactly_in_tune() {
    let x = play(&mut synth(r#"{"name": "sine"}"#), &[wheel(0, 1.0), on(0, 69, 100.0, 1)], 48000, 4096);
    let crossings = |x: &[f32]| x.windows(2).filter(|w| w[0] <= 0.0 && w[1] > 0.0).count() as f64;
    let half = &x[24000..48000];
    assert!((crossings(half) * 2.0 - 440.0 * 2f64.powf(2.0 / 12.0)).abs() <= 2.0, "{}", crossings(half));
}

#[test]
fn the_pedal_holds_notes_until_it_comes_up() {
    let level = |x: &[f32], at: usize| x[at..at + 2400].iter().fold(0.0f32, |m, v| m.max(v.abs()));
    for name in ["sine", "pad", "saw", "pluck"] {
        let json = format!(r#"{{"name": "{name}"}}"#);
        let dry = play(&mut synth(&json), &[on(0, 57, 100.0, 1), off(12000, 57, 1)], 96000, 512);
        let held = play(&mut synth(&json), &[control(0, 64, 127.0), on(0, 57, 100.0, 1), off(12000, 57, 1), control(48000, 64, 0.0)], 96000, 512);
        assert!(level(&dry, 36000) == 0.0, "{name}");
        assert!(level(&held, 36000) > 0.02, "{name}");
        assert!(level(&held, 72000) == 0.0, "{name}");
    }
}

#[test]
fn a_voice_taken_away_fades_instead_of_clicking() {
    // One loud sine, the oldest, under voices too quiet to matter; one more note takes it away at its peak.
    let mut events = vec![on(0, 45, 127.0, 0)];
    events.extend((1..VOICES as u32).map(|i| on(0, 45, 1.0, i)));
    let calm = play(&mut synth(r#"{"name": "sine"}"#), &events, 24000, 4096);
    events.push(on(11890, 45, 1.0, 999));
    let mut s = synth(r#"{"name": "sine"}"#);
    let full = play(&mut s, &events, 24000, 4096);
    assert_eq!(s.sounding(), VOICES);
    let step = |x: &[f32]| x[11000..13000].windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0f32, f32::max);
    assert!(step(&calm) > 0.001);
    assert!(step(&full) < 2.0 * step(&calm), "{} against {}", step(&full), step(&calm));
    assert!(full[12200..13000].iter().fold(0.0f32, |m, v| m.max(v.abs())) < 0.3 * calm[12200..13000].iter().fold(0.0f32, |m, v| m.max(v.abs())));
}

#[test]
fn the_same_note_has_the_same_attack_whatever_else_is_played() {
    for attack in ["touch", "alive", "steady"] {
        let json = format!(r#"{{"name": "pluck", "params": {{"attack": "{attack}"}}}}"#);
        let alone = play(&mut synth(&json), &[on(24000, 64, 100.0, 7)], 48000, 4096);
        let early = play(&mut synth(&json), &[on(0, 40, 100.0, 1), off(2400, 40, 1), on(24000, 64, 100.0, 7)], 48000, 4096);
        let part = |x: &[f32]| x[24000..28000].to_vec();
        let differs = part(&alone).iter().zip(part(&early)).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
        assert!(differs < 1e-6, "{attack}: {differs}");
    }
}

#[test]
fn repeated_plucks_differ_only_when_asked_and_all_play_at_the_same_level() {
    let rms = |x: &[f32]| lin_to_db(crate::math::sqrt(x.iter().map(|&v| f64::from(v).powi(2)).sum::<f64>() / x.len() as f64));
    for (attack, same) in [("steady", true), ("alive", false), ("touch", false)] {
        let json = format!(r#"{{"name": "pluck", "params": {{"attack": "{attack}"}}}}"#);
        for pitch in [52, 88] {
            let notes: Vec<Event> = (0..16).flat_map(|i| [on(i * 24000, pitch, 96.0, i), off(i * 24000 + 12000, pitch, i)]).collect();
            let x = play(&mut synth(&json), &notes, 16 * 24000, 4096);
            let hits: Vec<&[f32]> = (0..16).map(|i| &x[i * 24000..i * 24000 + 12000]).collect();
            assert_eq!(hits.iter().all(|h| *h == hits[0]), same, "{attack} {pitch}");
            let levels: Vec<f64> = hits.iter().map(|h| rms(h)).collect();
            let spread = levels.iter().copied().fold(f64::MIN, f64::max) - levels.iter().copied().fold(f64::MAX, f64::min);
            assert!(spread < 2.5, "{attack} {pitch}: {spread} dB");
        }
    }
}

#[test]
fn a_closed_hat_stops_an_open_one_where_the_kit_says_so() {
    for (kit, stops) in [("touch", true), ("big", true), ("classic", false)] {
        let json = format!(r#"{{"name": "kit", "params": {{"kit": "{kit}"}}}}"#);
        let open = play(&mut synth(&json), &[on(0, 46, 100.0, 1)], 24000, 4096);
        let both = play(&mut synth(&json), &[on(0, 46, 100.0, 1), on(4800, 42, 1.0, 2)], 24000, 4096);
        let after = |x: &[f32]| x[9600..14400].iter().map(|&v| f64::from(v).powi(2)).sum::<f64>();
        assert_eq!(after(&both) < 0.05 * after(&open), stops, "{kit}");
    }
}

#[test]
fn drums_play_on_channel_ten_of_any_instrument_and_hold_their_length() {
    let mut s = synth(r#"{"name": "saw"}"#);
    let kick = Event { channel: 9, ..on(0, 36, 110.0, 1) };
    let x = play(&mut s, &[kick, Event { channel: 9, ..off(480, 36, 1) }], 24000, 4096);
    assert!(x[9600..10000].iter().any(|v| v.abs() > 0.005));
    assert!(x[20000..].iter().all(|v| *v == 0.0));
}

#[test]
fn playing_allocates_nothing() {
    for name in NAMES {
        let mut s = synth(&format!(r#"{{"name": "{name}", "params": {{"kit": "big"}}}}"#));
        let mut out = vec![0.0; 2 * 512];
        let mut events = vec![control(0, 64, 127.0)];
        events.extend((0..200u32).map(|i| on(i, 40 + (i % 40) as u8, 100.0, i)));
        events.extend([wheel(300, 0.5), off(301, 40, 0), control(302, 64, 0.0), control(400, 120, 0.0)]);
        let before = crate::graph_tests::allocations();
        s.block(&events, &mut out);
        for _ in 0..20 {
            s.run(&mut out);
        }
        assert_eq!(crate::graph_tests::allocations(), before, "{name}");
    }
}

#[test]
fn a_wrong_setting_says_what_there_is() {
    let read = |json: &str| Settings::read(&crate::json::parse(json).unwrap()).err().unwrap();
    assert!(read(r#"{"name": "saw", "params": {"tone": "bright"}}"#).contains("warm, full, clean"));
    assert!(read(r#"{"name": "pluck", "params": {"attack": 2}}"#).contains("touch, alive, steady"));
    assert!(read(r#"{"name": "kit", "params": {"release_s": -1}}"#).contains("seconds"));
}
