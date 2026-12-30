//! The rules every finishing tool keeps, each shown failing on a planted fault.

use super::super::reverb::space::planted::{self, plant, Fault};
use crate::testkit::*;

struct Rules {
    kind: &'static str,
    /// Settings that should change nothing; none for tools that always colour.
    neutral: Option<&'static str>,
    delay: &'static str,
    busy: &'static str,
    /// Busy settings without any noise of the tool's own.
    quiet_busy: &'static str,
    sweep_from: &'static str,
    /// A control whose steps the sweep check must hear.
    stepped: (&'static str, f64, f64),
}

const RULES: &[Rules] = &[
    Rules {
        kind: "paw:limit",
        neutral: None,
        delay: r#"{"ceiling_db":0}"#,
        busy: r#"{"mode":"loudness","target_lufs":-11,"bands":"four","character":"dense","emphasis":0.5,"link":0.4,"auto_release":true}"#,
        quiet_busy: r#"{"gain_db":12,"bands":"four","character":"dense","emphasis":0.5}"#,
        sweep_from: r#"{"gain_db":9}"#,
        stepped: ("gain_db", 0.0, 24.0),
    },
    Rules {
        kind: "paw:clip",
        neutral: Some(r#"{}"#),
        delay: r#"{}"#,
        busy: r#"{"threshold_db":-12,"knee_db":3,"bands":"three"}"#,
        quiet_busy: r#"{"threshold_db":-12,"knee_db":3,"bands":"three","oversampling":"8x"}"#,
        sweep_from: r#"{"threshold_db":-9,"bands":"three"}"#,
        stepped: ("threshold_db", -24.0, 0.0),
    },
    Rules {
        kind: "paw:tape",
        neutral: None,
        delay: r#"{"drive_db":-6,"low_bump_db":0}"#,
        busy: r#"{"drive_db":12,"bias":-0.5,"hiss":0.5,"wow":0.5,"tuning":"two","speed":"7.5"}"#,
        quiet_busy: r#"{"drive_db":12,"bias":0.5,"wow":0.5}"#,
        sweep_from: r#"{"drive_db":6}"#,
        stepped: ("drive_db", -6.0, 18.0),
    },
    Rules {
        kind: "paw:low",
        neutral: Some(r#"{}"#),
        delay: r#"{}"#,
        busy: r#"{"level_db":6,"punch":0.5,"sustain":0.5,"harmonics":0.5,"peaks_db":4,"mono_below_hz":120}"#,
        quiet_busy: r#"{"level_db":6,"harmonics":1,"peaks_db":6,"peak_style":"gritty"}"#,
        sweep_from: r#"{"level_db":3}"#,
        stepped: ("level_db", -12.0, 12.0),
    },
    Rules {
        kind: "paw:width",
        neutral: Some(r#"{}"#),
        delay: r#"{}"#,
        busy: r#"{"width_pct":160,"low_pct":50,"bass_mono_hz":120,"make_stereo":"diffuse","recover":0.5}"#,
        quiet_busy: r#"{"high_pct":150,"make_stereo":"delayed","amount":1}"#,
        sweep_from: r#"{"make_stereo":"delayed"}"#,
        stepped: ("width_pct", 0.0, 200.0),
    },
    Rules {
        kind: "paw:dither",
        neutral: Some(r#"{"bits":"off","dc_filter":false}"#),
        delay: r#"{"bits":"off","dc_filter":false}"#,
        busy: r#"{"shape":"ear"}"#,
        quiet_busy: r#"{"shape":"high","bits":"24"}"#,
        sweep_from: r#"{}"#,
        stepped: ("amount", 0.0, 1.0),
    },
];

/// A move across the whole range in 25 ms adds no step above -60 dBFS over
/// what the sound needs at any setting on the way, as a slow sweep would show.
fn sweep(kind: &str, params: &str, control: &str, from: f64, to: f64) -> Result<(), String> {
    let x = sine(48000, 220.0, -6.0);
    let def = crate::tools::latest(kind).unwrap();
    let extra = if def.auto.default_on { r#""auto_level":false"# } else { "" };
    let choice = def.controls.iter().any(|c| c.name == control && !c.values.is_empty());
    let song = one_tool(kind, params, extra, false);
    let largest = |a: f64, b: f64| {
        let points = format!("[[0.25,{a}],[0.275,{b}]]");
        let moving = song.replacen("\"T\":{", &format!("\"T\":{{\"automation\":{{\"fx\":[{{\"tool\":\"x\",\"param\":\"{control}\",\"points\":{points}}}]}},"), 1);
        let run = render(&moving, &[("T", &x)], 48000, Options::default())?;
        Ok::<f32, String>(run.post("T")[0].windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0, f32::max))
    };
    let worst = largest(from, to)?;
    let mut needed = 0.0f32;
    let steps = if choice { 1 } else { 16 };
    for k in 0..=steps {
        let part = k as f64 / steps as f64;
        let at = if from > 0.0 && to / from > 8.0 { from * (to / from).powf(part) } else { from + (to - from) * part };
        needed = needed.max(largest(at, at)?);
    }
    if worst <= needed + 0.001 {
        Ok(())
    } else {
        Err(format!("sweep: a step of {worst}, the sound itself needs {}", needed + 0.001))
    }
}

#[test]
fn every_rule_holds_and_its_check_can_fail() {
    let mut all = Vec::new();
    for rules in RULES {
        let kind = rules.kind;
        let def = crate::tools::latest(kind).unwrap();
        let named = |what: &str, e: String| panic!("{kind} {what}: {e}");
        plant(Fault::None);
        check_bypass(kind, rules.busy).unwrap_or_else(|e| named("bypass", e));
        let x = noise(24000, 1, -6.0);
        let run = render(&one_tool(kind, rules.busy, "", false), &[("T", &x)], 24000, Options::default()).unwrap();
        assert!(max_difference(run.post("T"), &x).0 > 1e-5, "{kind}: the busy settings change nothing");

        if let Some(neutral) = rules.neutral {
            check_neutral(kind, neutral).unwrap_or_else(|e| named("neutral", e));
            plant(Fault::Uneven);
            check_neutral(kind, neutral).unwrap_err();
        }

        plant(Fault::None);
        check_delay(kind, rules.delay).unwrap_or_else(|e| named("delay", e));
        plant(Fault::Late);
        check_delay(kind, rules.delay).unwrap_err();

        plant(Fault::None);
        check_start_position(kind, rules.busy).unwrap_or_else(|e| named("start", e));
        plant(Fault::Leftover);
        assert!(check_start_position(kind, rules.busy).is_err(), "{kind}: the start check cannot fail");

        plant(Fault::None);
        check_bad_input(kind, rules.quiet_busy, 336_000).unwrap_or_else(|e| named("bad input", e));
        plant(Fault::Hiss);
        assert!(check_bad_input(kind, rules.quiet_busy, 336_000).is_err(), "{kind}: the bad input check cannot fail");

        plant(Fault::None);
        let failed: Vec<String> = def
            .controls
            .iter()
            .filter(|c| c.automatable)
            .filter_map(|c| sweep(kind, rules.sweep_from, c.name, c.min, c.max).err().map(|e| format!("{}: {e}", c.name)))
            .collect();
        if !failed.is_empty() {
            all.push(format!("{kind} {failed:?}"));
        }
        let (name, from, to) = rules.stepped;
        let index = def.controls.iter().position(|c| c.name == name).unwrap();
        plant(Fault::Stepped(index, (to - from) / 3.0));
        assert!(sweep(kind, rules.sweep_from, name, from, to).is_err(), "{kind}: the sweep check cannot fail");
        plant(Fault::None);
    }
    assert!(all.is_empty(), "{all:#?}");
}

#[test]
fn playing_asks_for_no_memory() {
    for rules in RULES {
        let def = crate::tools::latest(rules.kind).unwrap();
        plant(Fault::None);
        planted::check_allocations(def, rules.busy).unwrap_or_else(|e| panic!("{}: {e}", rules.kind));
        plant(Fault::Allocates);
        assert!(planted::check_allocations(def, rules.busy).is_err(), "{}: the check cannot fail", rules.kind);
    }
    plant(Fault::None);
}

#[test]
fn the_piece_length_never_changes_the_sound() {
    plant(Fault::None);
    for rules in RULES {
        let def = crate::tools::latest(rules.kind).unwrap();
        // Busy values by name; a choice is given by its position.
        let set: &[(&str, f64)] = match rules.kind {
            "paw:limit" => &[("gain_db", 12.0), ("bands", 1.0), ("character", 2.0), ("emphasis", 0.5)],
            "paw:clip" => &[("threshold_db", -18.0), ("bands", 2.0)],
            "paw:tape" => &[("drive_db", 12.0), ("hiss", 0.5), ("wow", 0.5)],
            "paw:low" => &[("level_db", 6.0), ("punch", 0.5), ("harmonics", 0.5), ("mono_below_hz", 120.0)],
            "paw:width" => &[("width_pct", 160.0), ("make_stereo", 1.0), ("bass_mono_hz", 120.0)],
            _ => &[("shape", 2.0)],
        };
        let params = planted::params(def, set, &[]);
        planted::check_pieces(&mut || (def.make)(&params), &params).unwrap_or_else(|e| panic!("{}: {e}", rules.kind));
        planted::check_pieces(&mut || Box::new(planted::PerCall(0)), &params).unwrap_err();
    }
}

/// The held envelope never lets a peak through, keeps the gain for its hold and
/// bends to it over the lookahead; the plain one is what it always was.
#[test]
fn the_held_envelope_holds_and_never_lets_a_peak_through() {
    use super::dsp::{Envelope, Release};
    let (look, hold) = (480, 1200);
    let release = Release { fast: 0.999, slow_attack: 0.0, slow_release: 0.0 };
    let mut z = 7u32;
    let need: Vec<f64> = (0..40_000)
        .map(|_| {
            z ^= z << 13;
            z ^= z >> 17;
            z ^= z << 5;
            if z % 700 == 0 { 0.2 + 0.8 * (z >> 16) as f64 / 65536.0 } else { 1.0 }
        })
        .collect();
    let mut env = Envelope::held(look, hold, look);
    let gain: Vec<f64> = need.iter().map(|&n| env.push(n, &release)).collect();
    for t in 0..need.len() - look {
        assert!(gain[t + look] <= need[t] + 1e-9, "a peak at {t} came through: {} over {}", gain[t + look], need[t]);
    }
    // One dip: full depth as it leaves, kept for the hold, then released; no corner on the way in.
    env.clear();
    let one: Vec<f64> = (0..6000).map(|i| env.push(if i == 1000 { 0.5 } else { 1.0 }, &release)).collect();
    assert_eq!(one[999], 1.0);
    for t in 1000 + look..1000 + look + hold {
        assert!((one[t] - 0.5).abs() < 1e-9, "not held at {t}: {}", one[t]);
    }
    assert!(one[1000 + look + hold + 400] > 0.55);
    let steepest = one[..1000 + look].windows(2).map(|w| w[0] - w[1]).fold(0.0, f64::max);
    assert!(steepest < 2.5 * 0.5 / look as f64, "{steepest}");
    assert!(one[1001] - one[1000] > -4e-5, "the gain starts moving gently");
}
