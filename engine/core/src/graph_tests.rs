//! Routing tests: keys, order, delay matching, groups, circles and scale.
//! Each check is also run against a planted fault that must make it fail.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

use crate::graph::{Fault, OutputKind, BLOCK};
use crate::testkit::*;

thread_local!(static ALLOCATIONS: Cell<usize> = const { Cell::new(0) });

/// Counts this thread's allocations, to prove that playing makes none.
struct Counting;

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let _ = ALLOCATIONS.try_with(|n| n.set(n.get() + 1));
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

/// Allocations made by this thread so far, for tools that prove they make none.
#[allow(dead_code)]
pub(crate) fn allocations() -> usize {
    ALLOCATIONS.with(Cell::get)
}

const LOOK: usize = 96;
const THRESHOLD: f64 = -30.0;
const DUCK: f64 = 18.0;
const ATTACK: f64 = 0.5;
const RELEASE: f64 = 20.0;
const N: usize = 24000;

/// An independent model of `paw:trim` ducking in song time: the track's sample
/// `m` is lowered by the key heard up to `m + LOOK`.
fn ducked(x: &Stereo, key: &Stereo) -> Stereo {
    let coef = |ms: f64| 1.0 - (-1.0 / (ms * 1e-3 * 48000.0)).exp();
    let (att, rel) = (coef(ATTACK), coef(RELEASE));
    let n = x[0].len();
    let mut env = 0.0f64;
    let mut envs = Vec::with_capacity(n + LOOK);
    for k in 0..n + LOOK {
        let l = key[0].get(k).copied().unwrap_or(0.0).abs();
        let r = key[1].get(k).copied().unwrap_or(0.0).abs();
        let level = 20.0 * (l.max(r) as f64).max(1e-12).log10();
        let target = (level - THRESHOLD).clamp(0.0, DUCK);
        env += if target > env { att } else { rel } * (target - env);
        envs.push(env);
    }
    stereo(n, |m| {
        let g = 10f64.powf(-envs[m + LOOK] / 20.0) as f32;
        (x[0][m] * g, x[1][m] * g)
    })
}

fn bursts(n: usize) -> Stereo {
    stereo(n, |i| {
        let on = (i / 3000) % 2 == 1;
        let v = if on { (0.6 * (i as f64 * 0.07).sin()) as f32 } else { 0.0 };
        (v, v)
    })
}

fn name(i: usize) -> String {
    format!("T{i:02}")
}

fn trim(keys: &[usize]) -> String {
    if keys.is_empty() {
        return String::new();
    }
    let from: Vec<String> = keys.iter().map(|&k| format!(r#"{{"track":"{}"}}"#, name(k))).collect();
    format!(
        r#"{{"fx":"paw:trim","id":"duck","params":{{"duck_db":{DUCK},"threshold_db":{THRESHOLD},"attack_ms":{ATTACK},"release_ms":{RELEASE}}},"key":{{"from":[{}]}}}}"#,
        from.join(",")
    )
}

/// Tracks declared from last to first, so declared order is the wrong order.
fn song(keys: &[Vec<usize>]) -> String {
    let tracks: Vec<String> = (0..keys.len()).rev().map(|i| format!(r#""{}":{{"fx":[{}]}}"#, name(i), trim(&keys[i]))).collect();
    format!(r#"{{"bpm":120,"tracks":{{{}}}}}"#, tracks.join(","))
}

fn sources(count: usize) -> Vec<Stereo> {
    (0..count).map(|i| if i == 0 { bursts(N) } else { sine(N, 150.0 + 40.0 * i as f64, -12.0) }).collect()
}

/// Renders and compares every track against the model; returns the worst error.
fn check(keys: &[Vec<usize>], fault: Option<Fault>) -> Result<f32, String> {
    let xs = sources(keys.len());
    let names: Vec<String> = (0..keys.len()).map(name).collect();
    let inputs: Vec<(&str, &Stereo)> = names.iter().map(String::as_str).zip(&xs).collect();
    let run = render(&song(keys), &inputs, N, Options { fault, ..Options::default() })?;
    // The model, in the order the keys need.
    let mut want: Vec<Option<Stereo>> = vec![None; keys.len()];
    while want.iter().any(Option::is_none) {
        for i in 0..keys.len() {
            if want[i].is_some() || keys[i].iter().any(|&k| want[k].is_none()) {
                continue;
            }
            want[i] = Some(if keys[i].is_empty() {
                xs[i].clone()
            } else {
                // Loudest wins, sample by sample.
                let key = stereo(N, |m| {
                    let pick = |c: usize| keys[i].iter().map(|&k| want[k].as_ref().unwrap()[c][m]).fold(0.0f32, |a, b| if b.abs() > a.abs() { b } else { a });
                    (pick(0), pick(1))
                });
                ducked(&xs[i], &key)
            });
        }
    }
    let mut worst = 0.0f32;
    for i in 0..keys.len() {
        // Skip the last lookahead, where the model has no future key.
        let cut = |s: &Stereo| [s[0][..N - 4096].to_vec(), s[1][..N - 4096].to_vec()];
        let (d, at) = max_difference(&cut(run.post(&names[i])), &cut(want[i].as_ref().unwrap()));
        worst = worst.max(d);
        if d > 1e-4 {
            return Err(format!("track {} differs by {d} at sample {at}", names[i]));
        }
    }
    Ok(worst)
}

fn fails_with_faults(keys: &[Vec<usize>]) {
    for fault in [Fault::DeclaredOrder, Fault::LateKey] {
        let result = check(keys, Some(fault));
        assert!(result.is_err(), "the planted fault {fault:?} passed: {result:?}");
    }
}

/// One source lowers every other track of a 24-track song.
fn fan_out() -> Vec<Vec<usize>> {
    (0..24).map(|i| if i == 0 { vec![] } else { vec![0] }).collect()
}

/// A chain through all 24: each lowered track is the next key.
fn chain() -> Vec<Vec<usize>> {
    (0..24).map(|i| if i == 0 { vec![] } else { vec![i - 1] }).collect()
}

/// Both at once: every track hears the first and its neighbour.
fn both() -> Vec<Vec<usize>> {
    (0..24).map(|i| match i { 0 => vec![], 1 => vec![0], _ => vec![0, i - 1] }).collect()
}

/// Many push one: the last track hears all 23 others.
fn fan_in() -> Vec<Vec<usize>> {
    (0..24).map(|i| if i == 23 { (0..23).collect() } else { vec![] }).collect()
}

#[test]
fn one_source_lowers_every_other_track() {
    assert!(check(&fan_out(), None).unwrap() < 1e-4);
    fails_with_faults(&fan_out());
}

#[test]
fn a_chain_through_all_tracks() {
    assert!(check(&chain(), None).unwrap() < 1e-4);
    fails_with_faults(&chain());
}

#[test]
fn a_chain_and_a_fan_at_once() {
    assert!(check(&both(), None).unwrap() < 1e-4);
    fails_with_faults(&both());
}

#[test]
fn many_push_one() {
    assert!(check(&fan_in(), None).unwrap() < 1e-4);
    fails_with_faults(&fan_in());
}

#[test]
fn delays_add_along_the_chain_and_are_reported() {
    let g = build(&song(&chain())).unwrap();
    assert_eq!(g.stem_latency, 23 * LOOK);
    assert_eq!(build(&song(&fan_out())).unwrap().stem_latency, LOOK);
}

fn circle(keys: &[Vec<usize>]) -> String {
    match build(&song(keys)) {
        Ok(_) => panic!("a circle loaded"),
        Err(e) => e,
    }
}

#[test]
fn a_circle_is_refused_with_a_plain_message() {
    let e = circle(&[vec![1], vec![0]]);
    assert!(e.starts_with("A circle can't be played: "), "{e}");
    assert!(e.contains("T00 Trim listens to T01") && e.contains("T01 Trim listens to T00"), "{e}");
    let mut long = chain();
    long[0] = vec![23];
    assert!(circle(&long).contains("listens to"));
    // A key taken before the tools closes no circle.
    let pre = song(&[vec![1], vec![0]]).replacen(r#""track":"T01""#, r#""track":"T01","tap":"pre""#, 1);
    assert!(build(&pre).is_ok(), "{:?}", build(&pre).err());
}

fn linked(link: bool) -> String {
    let stage = |i: usize| {
        let link = if link { r#","link":"drums""# } else { "" };
        let key = if i == 0 { r#","key":{"track":"T03"}"# } else { "" };
        format!(r#""{}":{{"fx":[{{"fx":"paw:trim","id":"g","params":{{"duck_db":{DUCK},"threshold_db":{THRESHOLD},"attack_ms":{ATTACK},"release_ms":{RELEASE}}}{key}{link}}}]}}"#, name(i))
    };
    format!(r#"{{"bpm":120,"tracks":{{{},{},{},"T03":{{}}}}}}"#, stage(2), stage(1), stage(0))
}

fn group_check(fault: Option<Fault>, link: bool) -> Result<(), String> {
    let quiet = sine(N, 100.0, -50.0);
    let other = sine(N, 300.0, -50.0);
    let third = sine(N, 500.0, -50.0);
    let key = bursts(N);
    let inputs = [("T00", &quiet), ("T01", &other), ("T02", &third), ("T03", &key)];
    let run = render(&linked(link), &inputs, N, Options { fault, ..Options::default() })?;
    // Every member hears the same sum (the first one's key, the others' inputs), so all move together.
    let sum = stereo(N, |i| (key[0][i] + other[0][i] + third[0][i], key[1][i] + other[1][i] + third[1][i]));
    for (n, x) in [("T00", &quiet), ("T01", &other), ("T02", &third)] {
        let cut = |s: &Stereo| [s[0][..N - 4096].to_vec(), s[1][..N - 4096].to_vec()];
        let (d, at) = max_difference(&cut(run.post(n)), &cut(&ducked(x, &sum)));
        if d > 1e-6 {
            return Err(format!("{n} differs by {d} at {at}"));
        }
    }
    Ok(())
}

#[test]
fn a_linked_group_moves_together() {
    group_check(None, true).unwrap();
    assert!(group_check(None, false).is_err(), "without the link only the first member hears the key");
    assert!(group_check(Some(Fault::DeclaredOrder), true).is_err());
    assert!(group_check(Some(Fault::LateKey), true).is_err());
}

#[test]
fn a_band_limited_key_only_hears_its_band() {
    let low = sine(N, 60.0, -6.0);
    let target = sine(N, 1000.0, -12.0);
    let song = |band: &str| {
        format!(r#"{{"tracks":{{"A":{{}},"B":{{"fx":[{{"fx":"paw:trim","id":"d","params":{{"duck_db":24}},"key":{{"track":"A"{band}}}}}]}}}}}}"#)
    };
    let level = |s: &str| {
        let run = render(s, &[("A", &low), ("B", &target)], N, Options::default()).unwrap();
        run.post("B")[0][12000..].iter().fold(0.0f32, |m, v| m.max(v.abs()))
    };
    let wide = level(&song(""));
    let high_only = level(&song(r#","lo_hz":500"#));
    let low_only = level(&song(r#","hi_hz":200"#));
    assert!(wide < 0.05 && low_only < 0.05, "{wide} {low_only}");
    assert!((high_only - 0.2512).abs() < 0.001, "{high_only}");
}

#[test]
fn fader_tap_follows_the_fader_and_mute() {
    let key = sine(N, 200.0, -6.0);
    let target = sine(N, 1000.0, -12.0);
    let song = |tap: &str, fader: &str| {
        format!(r#"{{"tracks":{{"A":{{{fader}}},"B":{{"fx":[{{"fx":"paw:trim","id":"d","params":{{"duck_db":24}},"key":{{"track":"A","tap":"{tap}"}}}}]}}}}}}"#)
    };
    let level = |s: String| {
        let run = render(&s, &[("A", &key), ("B", &target)], N, Options::default()).unwrap();
        run.post("B")[0][12000..].iter().fold(0.0f32, |m, v| m.max(v.abs()))
    };
    assert!(level(song("post", r#""mute":true"#)) < 0.05, "a muted track still keys before its fader");
    assert!(level(song("fader", r#""mute":true"#)) > 0.25, "a muted track can't key after its fader");
    assert!(level(song("fader", r#""gain_db":-40"#)) > 0.25);
}

#[test]
fn the_master_sums_faders_and_sends_in_time() {
    let x = sine(N, 200.0, -12.0);
    let song = r#"{"tracks":{"A":{"gain_db":-6,"sends":{"Hall":-6}},"B":{"fx":[{"fx":"paw:trim","id":"t"}]}},"returns":{"Hall":{"chain":[],"gain_db":0}}}"#;
    let silent = [vec![0.0; N], vec![0.0; N]];
    let run = render(song, &[("A", &x), ("B", &silent)], N, Options::default()).unwrap();
    let g = 10f64.powf(-6.0 / 20.0) as f32;
    let want = stereo(N, |i| {
        let dry = x[0][i] * g;
        let v = dry + dry * g;
        (v, v)
    });
    assert!(max_difference(run.master(), &want).0 < 1e-6, "{:?}", max_difference(run.master(), &want));
    assert!(max_difference(run.get(OutputKind::Return, "Hall"), &stereo(N, |i| (x[0][i] * g * g, x[1][i] * g * g))).0 < 1e-6);
}

/// The older side-chain as the render computed it: a follower on the key,
/// scaled by its loudest point, applied to the target.
fn followed(x: &Stereo, key: &Stereo, amount: f32) -> Stereo {
    let coef = |ms: f64| (-1.0 / (ms * 0.001 * 48000.0f64).max(1.0)).exp();
    let (att, rel) = (coef(5.0), coef(120.0));
    let mut env = Vec::new();
    let mut cur = 0.0f64;
    for i in 0..key[0].len() {
        let v = key[0][i].abs().max(key[1][i].abs()) as f64;
        let a = if v > cur { att } else { rel };
        cur = a * cur + (1.0 - a) * v;
        env.push(cur);
    }
    let top = env.iter().cloned().fold(0.0f64, f64::max);
    stereo(x[0].len(), |i| {
        let g = 1.0f32 - amount * (env[i] / top) as f32;
        (x[0][i] * g, x[1][i] * g)
    })
}

#[test]
fn stored_values_that_arrive_while_playing_are_moved_to_over_a_second() {
    let song = r#"{"tracks":{"A":{"fx":[{"fx":"paw:trim","id":"t","auto_level":true,"params":{"gain_db":-6}}]}}}"#;
    let tone = sine(8 * 48000, 1000.0, -12.0);
    let mut g = build(song).unwrap();
    let name = g.tool_names()[0].1.to_string();
    let track = g.outputs.iter().find(|o| o.kind == OutputKind::Track).unwrap().node;
    // The gain heard in each block, in dB.
    let play = |g: &mut crate::graph::Graph, blocks: usize| -> Vec<f64> {
        (0..blocks)
            .map(|_| {
                let at = g.frame as usize;
                g.ext[0][..BLOCK].copy_from_slice(&tone[0][at..at + BLOCK]);
                g.ext[0][BLOCK..].copy_from_slice(&tone[1][at..at + BLOCK]);
                g.run();
                let out: f64 = g.bufs[track][..BLOCK].iter().map(|&v| (v as f64).powi(2)).sum();
                let heard: f64 = tone[0][at..at + BLOCK].iter().map(|&v| (v as f64).powi(2)).sum();
                10.0 * (out / heard).log10()
            })
            .collect()
    };
    let steepest = |v: &[f64]| v.windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0, f64::max);
    let before = *play(&mut g, 750).last().unwrap();
    assert!(before.abs() < 0.2, "the running estimate has not made up the trim: {before}");
    // Stored values 8 dB under the ones in use.
    assert!(g.load_lane(&name, 0, vec![-2.0; 80], vec![-12.0; 80], Vec::new(), Vec::new()));
    let after = play(&mut g, 750);
    let heard: Vec<f64> = [before].into_iter().chain(after.iter().copied()).collect();
    assert!(steepest(&heard) < 0.05, "jumped {} dB between blocks", steepest(&heard));
    let stored = -8.0;
    assert!((after[400] - stored).abs() < 0.01, "{}", after[400]);
    // After a jump the stored values are there at once.
    g.seek(48000);
    let jumped = play(&mut g, 4)[2];
    assert!((jumped - stored).abs() < 0.01, "{jumped}");
    // Values that arrive before anything is heard are there from the first block.
    let mut g = build(song).unwrap();
    assert!(g.load_lane(&name, 0, vec![4.0; 80], vec![-12.0; 80], Vec::new(), Vec::new()));
    assert!((play(&mut g, 4)[2] + 2.0).abs() < 0.01);
}

#[test]
fn an_edit_takes_over_unchanged_tools_without_making_them_again() {
    let song = r#"{"bpm":120,"tracks":{"A":{"fx":[{"fx":"paw:comp","id":"c","params":{"threshold_db":-30}},{"fx":"paw:eq","id":"e","params":{"bands":[{"id":"b","hz":900,"db":6}]}}],"sends":{"H":-6}}}, "returns":{"H":{"chain":[{"fx":"paw:reverb","id":"r"}]}},"master":{"ceiling_db":-1}}"#;
    let edited = song.replace("-30", "-24");
    let tone = noise(96 * BLOCK, 3, -12.0);
    let play = |g: &mut crate::graph::Graph, from: usize, blocks: usize| -> Vec<f32> {
        let master = g.outputs.iter().find(|o| o.kind == OutputKind::Master).unwrap().node;
        (from..from + blocks)
            .flat_map(|k| {
                g.ext[0][..BLOCK].copy_from_slice(&tone[0][k * BLOCK..(k + 1) * BLOCK]);
                g.ext[0][BLOCK..].copy_from_slice(&tone[1][k * BLOCK..(k + 1) * BLOCK]);
                g.run();
                g.bufs[master].to_vec()
            })
            .collect()
    };
    let session = |text: &str| crate::session::read(&crate::json::parse(text).unwrap()).unwrap();
    let running = || {
        let mut g = build(song).unwrap();
        play(&mut g, 0, 48);
        g
    };
    // Every tool made anew, as before.
    let old = running();
    let mut whole = crate::graph::Graph::build(&session(&edited)).unwrap();
    assert_eq!(whole.unmade(), 0);
    whole.adopt(old);
    // Only the edited compressor is made.
    let old = running();
    let mut taken = crate::graph::Graph::prepare(&session(&edited), Some(&old)).unwrap();
    assert_eq!(taken.unmade(), 2, "the equaliser and the reverb");
    taken.adopt(old);
    taken.room();
    assert_eq!(taken.unmade(), 0);
    let (a, b) = (play(&mut whole, 48, 48), play(&mut taken, 48, 48));
    assert!(a.iter().any(|&v| v != 0.0));
    assert_eq!(a, b);
}

#[test]
fn a_tool_with_ranges_or_a_recording_is_taken_over_only_while_both_stay() {
    let ir = |seed: f32| -> Vec<f32> { (0..256).map(|i| if i < 2 { seed } else { 0.0 }).collect() };
    crate::data::register("h", &ir(0.5)).unwrap();
    let song = r#"{"tracks":{"A":{"fx":[{"fx":"paw:cabinet","id":"c","file":"h"},{"fx":"paw:drive","id":"d","ranges":[{"id":"r","lo_hz":300,"hi_hz":3000}]},{"fx":"paw:trim","id":"t","beside":true}]}}}"#;
    let edited = song.replace(r#""id":"t","beside":true"#, r#""id":"t","beside":true,"params":{"gain_db":-6}"#);
    let tone = noise(192 * BLOCK, 3, -12.0);
    let play = |g: &mut crate::graph::Graph, from: usize, blocks: usize| -> Vec<f32> {
        let master = g.outputs.iter().find(|o| o.kind == OutputKind::Master).unwrap().node;
        (from..from + blocks)
            .flat_map(|k| {
                g.ext[0][..BLOCK].copy_from_slice(&tone[0][k * BLOCK..(k + 1) * BLOCK]);
                g.ext[0][BLOCK..].copy_from_slice(&tone[1][k * BLOCK..(k + 1) * BLOCK]);
                g.run();
                g.bufs[master].to_vec()
            })
            .collect()
    };
    let session = |text: &str| crate::session::read(&crate::json::parse(text).unwrap()).unwrap();
    let running = || {
        let mut g = build(song).unwrap();
        play(&mut g, 0, 96);
        g
    };
    let old = running();
    let mut whole = crate::graph::Graph::build(&session(&edited)).unwrap();
    whole.adopt(old);
    let old = running();
    let mut taken = crate::graph::Graph::prepare(&session(&edited), Some(&old)).unwrap();
    assert_eq!(taken.unmade(), 2, "the cabinet and the ranged saturation");
    assert_eq!(taken.latency, whole.latency);
    taken.adopt(old);
    taken.room();
    assert_eq!(taken.unmade(), 0);
    let (a, b) = (play(&mut whole, 96, 96), play(&mut taken, 96, 96));
    assert!(a.iter().any(|&v| v != 0.0));
    assert_eq!(a, b);
    // Another recording under the same name is another tool.
    let old = running();
    crate::data::register("h", &ir(0.25)).unwrap();
    let other = crate::graph::Graph::prepare(&session(&edited), Some(&old)).unwrap();
    assert_eq!(other.unmade(), 1, "only the saturation");
}

#[test]
fn the_older_side_chain_lowers_after_the_sends() {
    let song = r#"{"tracks":{"Pad":{"sends":{"Hall":0}},"Kick":{}},"returns":{"Hall":{"chain":[]}},"master":{"sidechain":{"key_track":"Kick","targets":{"Pad":0.8}}}}"#;
    let pad = sine(N, 300.0, -12.0);
    let kick = bursts(N);
    let inputs = [("Pad", &pad), ("Kick", &kick)];
    let run = render(song, &inputs, N, Options::default()).unwrap();
    let want = followed(&pad, &kick, 0.8);
    let (d, at) = max_difference(run.get(OutputKind::Track, "Pad"), &want);
    assert!(d < 1e-6, "{d} at {at}");
    assert!(max_difference(run.get(OutputKind::Return, "Hall"), &pad).0 < 1e-6, "the send is taken before the side-chain");
    // The check can fail: without the whole-song pass the scale is only what was heard so far.
    let early = render(song, &inputs, N, Options { live_only: true, ..Options::default() }).unwrap();
    assert!(max_difference(early.get(OutputKind::Track, "Pad"), &want).0 > 1e-3);
    // A jump gives the same sound as playing through, once the follower has caught up.
    let jumped = render(song, &inputs, N / 2, Options { start: N / 2, ..Options::default() }).unwrap();
    let tail = |s: &Stereo, from: usize| [s[0][from..].to_vec(), s[1][from..].to_vec()];
    let part = max_difference(&tail(jumped.get(OutputKind::Track, "Pad"), N / 2 - 1000), &tail(&want, N - 1000));
    assert!(part.0 < 1e-4, "{part:?}");
    // A muted key lowers nothing.
    let muted = render(&song.replace(r#""Kick":{}"#, r#""Kick":{"mute":true}"#), &inputs, N, Options::default()).unwrap();
    assert!(max_difference(muted.get(OutputKind::Track, "Pad"), &pad).0 < 1e-6);
}

#[test]
fn a_plug_in_return_gets_its_sends_and_is_fed_back() {
    let song = r#"{"tracks":{"A":{"sends":{"Room":-6}},"B":{"sends":{"Room":0}}},"returns":{"Room":{"chain":[{"fx":"Reverb"}]}}}"#;
    let a = sine(N, 200.0, -12.0);
    let b = sine(N, 500.0, -12.0);
    let printed = sine(N, 90.0, -20.0);
    let run = render(song, &[("A", &a), ("B", &b), ("Room", &printed)], N, Options::default()).unwrap();
    let half = 10f64.powf(-6.0 / 20.0) as f32;
    let sends = stereo(N, |i| (a[0][i] * half + b[0][i], a[1][i] * half + b[1][i]));
    assert!(max_difference(run.get(OutputKind::Send, "Room"), &sends).0 < 1e-6);
    let mix = stereo(N, |i| (a[0][i] + b[0][i] + printed[0][i], a[1][i] + b[1][i] + printed[1][i]));
    assert!(max_difference(run.master(), &mix).0 < 1e-6);
    assert!(max_difference(run.get(OutputKind::Bus, "Mix"), &mix).0 < 1e-6);
    let keyed = song.replace(r#""A":{"#, r#""A":{"fx":[{"fx":"paw:trim","id":"d","key":{"return":"Room"}}],"#);
    let Err(reason) = build(&keyed) else { panic!("a key from a plug-in return loaded") };
    assert!(reason.contains("return with plug-in effects"), "{reason}");
}

#[test]
fn a_tool_on_a_return_or_the_master_hears_keys() {
    let pad = sine(N, 1000.0, -12.0);
    let kick = bursts(N);
    let silent = [vec![0.0; N], vec![0.0; N]];
    let duck = r#"{"fx":"paw:trim","id":"d","params":{"duck_db":24},"key":{"track":"Kick","tap":"fader"}}"#;
    for song in [
        format!(r#"{{"tracks":{{"Pad":{{"sends":{{"Hall":0}},"gain_db":0}},"Kick":{{"mute":false,"gain_db":0}}}},"returns":{{"Hall":{{"chain":[{duck}]}}}}}}"#),
        format!(r#"{{"tracks":{{"Pad":{{}},"Kick":{{}}}},"master":{{"fx":[{duck}]}}}}"#),
    ] {
        let run = render(&song, &[("Pad", &pad), ("Kick", &silent)], N, Options::default()).unwrap();
        let ducked = render(&song, &[("Pad", &pad), ("Kick", &kick)], N, Options::default()).unwrap();
        let level = |s: &Stereo| s[0][9100..11900].iter().fold(0.0f32, |m, v| m.max(v.abs()));
        // On the master the kick is in the mix too, so only the ducked pad and the kick remain.
        let (kind, name, limit) = if song.contains("Hall") { (OutputKind::Return, "Hall", 0.05) } else { (OutputKind::Master, "Master", 0.2) };
        assert!(level(run.get(kind, name)) > 0.2, "{song}");
        assert!(level(ducked.get(kind, name)) < limit, "{song}");
        assert!(build(&song).unwrap().whole_mix, "{song}");
    }
}

#[test]
fn the_whole_mix_runs_when_a_song_needs_it() {
    let whole = |song: &str| build(song).unwrap().whole_mix;
    assert!(!whole(r#"{"tracks":{"A":{"fx":[{"fx":"paw:trim","id":"t"}]}},"master":{"fx":[],"ceiling_db":-1,"limiter":"true_peak"}}"#));
    assert!(whole(r#"{"tracks":{"A":{}},"master":{"mix":"core"}}"#));
    assert!(whole(r#"{"tracks":{"A":{"fx":[{"fx":"paw:trim","id":"t","key":{"track":"B"}}]},"B":{}}}"#));
    assert!(whole(r#"{"tracks":{"A":{}},"returns":{"H":{"chain":[{"fx":"paw:trim","id":"t"}]}}}"#));
    assert!(whole(r#"{"tracks":{"A":{}},"master":{"fx":[{"fx":"paw:trim","id":"t"}]}}"#));
    // A master with a plug-in stays on the older path.
    assert!(!whole(r#"{"tracks":{"A":{}},"master":{"mix":"core","fx":[{"fx":"Gain"}]}}"#));
}

#[test]
fn the_master_limiter_holds_its_ceiling_and_leaves_quiet_sound() {
    let song = r#"{"tracks":{"A":{"gain_db":12},"B":{}},"master":{"ceiling_db":-1,"limiter":"true_peak"}}"#;
    let loud = noise(N, 4, -6.0);
    let tone = sine(N, 100.0, -6.0);
    let run = render(song, &[("A", &loud), ("B", &tone)], N, Options::default()).unwrap();
    assert_eq!(run.latency, crate::tools::limit::LATENCY);
    let peak = run.master()[0].iter().chain(&run.master()[1]).fold(0.0f32, |m, v| m.max(v.abs()));
    assert!(peak <= 10f64.powf(-1.0 / 20.0) as f32, "{peak}");
    let quiet = sine(N, 1000.0, -20.0);
    let run = render(song, &[("B", &quiet)], N, Options::default()).unwrap();
    let (d, _) = max_difference(&[run.master()[0][200..N - 200].to_vec(), run.master()[1][200..N - 200].to_vec()], &[quiet[0][200..N - 200].to_vec(), quiet[1][200..N - 200].to_vec()]);
    assert!(d < 1e-4, "{d}");
    // The check can fail: without the limiter the mix is far over the ceiling.
    let open = render(&song.replace("true_peak", "off"), &[("A", &loud)], N, Options::default()).unwrap();
    assert!(open.master()[0].iter().any(|v| v.abs() > 1.0));
    check_bypass("paw:limit", r#"{}"#).unwrap();
    check_delay("paw:limit", r#"{}"#).unwrap();
    check_start_position("paw:limit", r#"{"ceiling_db":-20}"#).unwrap();
    check_bad_input("paw:limit", r#"{"ceiling_db":-12}"#, 48000).unwrap();
}

#[test]
fn a_track_tool_knows_its_own_fader() {
    let song = r#"{"bpm":120,"tracks":{"A":{"gain_db":-12,"fx":[{"fx":"paw:trim","id":"a"}]},"B":{"gain_db":-3,"automation":{"gain_db":[[0,-6],[1,-6]]},"fx":[{"fx":"paw:trim","id":"b"}]},"C":{"mute":true,"fx":[{"fx":"paw:trim","id":"c"}]}},"master":{"fx":[{"fx":"paw:trim","id":"m"}]}}"#;
    let mut g = build(song).unwrap();
    let own = |g: &crate::graph::Graph, name: &str| {
        let node = g.tool_names().into_iter().find(|(_, n)| *n == name).unwrap().0;
        g.tool(node).unwrap().own_gain_db(0.0)
    };
    assert_eq!(["track:A/a", "track:B/b", "track:C/c", "master/m"].map(|n| own(&g, n)), [-12.0, -6.0, -120.0, 0.0]);
    g.fader("B", -20.0, 0.0, true, [false, true]);
    assert_eq!(own(&g, "track:B/b"), -20.0);
}

#[test]
fn playing_allocates_nothing() {
    let song = r#"{"bpm":120,"tracks":{"A":{"sends":{"Hall":-6}},"B":{"fx":[{"fx":"paw:trim","id":"d","auto_level":true,"params":{"duck_db":12},"key":{"track":"A"}}]}},"returns":{"Hall":{"chain":[]}}}"#;
    let mut g = build(song).unwrap();
    let noisy = noise(BLOCK, 1, -12.0);
    let play = |g: &mut crate::graph::Graph, seconds: usize| {
        let before = ALLOCATIONS.with(Cell::get);
        for _ in 0..seconds * 48000 / BLOCK {
            for k in 0..g.ext.len() {
                for c in 0..2 {
                    g.ext[k][c * BLOCK..(c + 1) * BLOCK].copy_from_slice(&noisy[c]);
                }
            }
            g.run();
        }
        ALLOCATIONS.with(Cell::get) - before
    };
    assert_eq!(play(&mut g, 20), 0, "the running estimate allocated");
    g.solve();
    g.seek(0);
    assert_eq!(play(&mut g, 20), 0, "replaying allocated");
    let node = g.tool_names()[0].0;
    g.set(node, crate::session::Target::Top(0), -3.0);
    assert_eq!(play(&mut g, 20), 0, "measuring again after a knob move allocated");
    // The check can fail: past the reserved length the values need more room.
    g.seek(48000 * 700);
    assert!(play(&mut g, 1) > 0);
}

#[test]
fn every_tool_rule_holds_for_the_worked_example() {
    let neutral = r#"{}"#;
    check_bypass("paw:trim", r#"{"gain_db":-12}"#).unwrap();
    check_neutral("paw:trim", neutral).unwrap();
    check_delay("paw:trim", neutral).unwrap();
    check_start_position("paw:trim", r#"{"gain_db":3}"#).unwrap();
    check_bad_input("paw:trim", r#"{"gain_db":6}"#, 9600).unwrap();
    check_sweep("paw:trim", neutral, "gain_db", -48.0, 0.0).unwrap();
    check_sweep("paw:trim", neutral, "bypass", 0.0, 1.0).unwrap();
}

#[test]
fn the_checks_fail_on_wrong_answers() {
    assert!(check_neutral("paw:trim", r#"{"gain_db":0.1}"#).is_err());
    assert!(check_bypass("paw:trim", r#"{}"#).is_ok());
}

#[test]
fn a_bypassed_tool_rests_and_wakes_without_a_dip() {
    let song = r#"{"tracks":{"A":{"fx":[{"fx":"paw:trim","id":"a","bypass":true,"params":{"gain_db":-12}}]}}}"#;
    let mut g = build(song).unwrap();
    let node = g.tool_names()[0].0;
    let out = g.outputs.iter().find(|o| o.kind == OutputKind::Post).unwrap().node;
    // A steady level, so any step shows.
    let play = |g: &mut crate::graph::Graph| {
        let mut heard = Vec::new();
        for _ in 0..40 {
            g.ext[0] = [0.5; 2 * BLOCK];
            g.run();
            heard.extend_from_slice(&g.bufs[out][..BLOCK]);
        }
        heard
    };
    let resting = play(&mut g);
    assert!(resting[1000..].iter().all(|&v| v == 0.5), "bypass");
    g.set(node, crate::session::Target::Std(0), 0.0);
    let waking = play(&mut g);
    // The level only falls, from the untouched one to the lowered one.
    assert!(waking.windows(2).all(|w| w[1] <= w[0]), "a step upwards");
    assert!((waking[waking.len() - 1] - 0.5 * 10f32.powf(-12.0 / 20.0)).abs() < 1e-4);
}

#[test]
fn a_settled_tool_loses_nothing() {
    // A burst, a long rest in which the tool settles, and a burst again.
    let x = stereo(480_000, |i| if i % 400_000 < 4800 { (0.5, -0.5) } else { (0.0, 0.0) });
    let song = r#"{"tracks":{"A":{"fx":[{"fx":"paw:trim","id":"a","params":{"gain_db":-6}}]}}}"#;
    let run = render(song, &[("A", &x)], x[0].len(), Options::default()).unwrap();
    let gain = crate::math::gain_fast(-6.0) as f32;
    let wanted = stereo(x[0].len(), |i| (x[0][i] * gain, x[1][i] * gain));
    assert!(max_difference(run.post("A"), &wanted).0 < 1e-6);
}

#[test]
fn listening_gives_only_what_a_tool_or_the_chain_changes() {
    let song = r#"{"tracks":{"A":{"fx":[{"fx":"paw:trim","id":"a","params":{"gain_db":-6}},{"fx":"paw:trim","id":"b","params":{"gain_db":-12}}]},"B":{}}}"#;
    let mut g = build(song).unwrap();
    let nodes: Vec<usize> = g.tool_names().iter().map(|&(n, _)| n).collect();
    // A steady level on both tracks: what each output carries once settled.
    let settled = |g: &mut crate::graph::Graph| {
        for _ in 0..40 {
            g.ext.iter_mut().for_each(|b| *b = [0.5; 2 * BLOCK]);
            g.run();
        }
        g.outputs.iter().filter(|o| matches!(o.kind, OutputKind::Post | OutputKind::Master)).map(|o| (o.name.clone(), g.bufs[o.node][BLOCK - 1])).collect::<std::collections::HashMap<_, _>>()
    };
    let gain = |db: f64| crate::math::gain_fast(db) as f32;
    let normal = settled(&mut g);
    for (node, change) in [(Some(nodes[0]), gain(-6.0) - 1.0), (Some(nodes[1]), gain(-6.0) * gain(-12.0) - gain(-6.0)), (None, gain(-6.0) * gain(-12.0) - 1.0)] {
        assert!(g.listen(Some(("A", node))));
        let heard = settled(&mut g);
        for name in ["A", "Master"] {
            assert!((heard[name] - 0.5 * change).abs() < 1e-6, "{node:?} {name}: {} for {}", heard[name], 0.5 * change);
        }
        assert_eq!(heard["B"], 0.0);
    }
    assert!(!g.listen(Some(("B", Some(nodes[0])))), "a tool of another track");
    assert_eq!(settled(&mut g), normal, "switched off");
}

#[test]
fn listening_to_a_creative_tool_gives_its_change_in_time() {
    let tone = noise(750 * BLOCK, 5, -12.0);
    let play = |g: &mut crate::graph::Graph| -> Vec<f32> {
        let post = g.outputs.iter().find(|o| o.kind == OutputKind::Post && o.name == "A").unwrap().node;
        (0..750)
            .flat_map(|k| {
                g.ext[0][..BLOCK].copy_from_slice(&tone[0][k * BLOCK..(k + 1) * BLOCK]);
                g.ext[0][BLOCK..].copy_from_slice(&tone[1][k * BLOCK..(k + 1) * BLOCK]);
                g.run();
                g.bufs[post][..BLOCK].to_vec()
            })
            .collect()
    };
    let ranges = r#","ranges":[{"id":"r","lo_hz":300,"hi_hz":3000}]"#;
    let beside = r#",{"fx":"paw:trim","id":"t","beside":true,"params":{"gain_db":-6}}"#;
    for kind in ["chorus", "ringmod", "chop", "filter", "cabinet", "media", "vocoder"] {
        // The tool alone, on two ranges of the sound, and beside another tool.
        for (more, next, dry) in [("", "", 1.0), (ranges, "", 1.0), ("", beside, crate::math::gain_fast(-6.0) as f32)] {
            let song = format!(r#"{{"tracks":{{"A":{{"fx":[{{"fx":"paw:{kind}","id":"x"{more}}}{next}]}}}}}}"#);
            let mut normal = build(&song).unwrap();
            let mut alone = build(&song).unwrap();
            let node = alone.tool_names()[0].0;
            assert!(alone.listen(Some(("A", Some(node)))));
            let late = alone.latency;
            let (all, heard) = (play(&mut normal), play(&mut alone));
            let mut loudest = 0.0f32;
            for i in 0..all.len() {
                let went_in = if i < late { 0.0 } else { tone[0][i - late] };
                let change = all[i] - dry * went_in;
                loudest = loudest.max(change.abs());
                assert!((heard[i] - change).abs() < 1e-5, "{kind} {more} {next} at {i}: {} for {change}", heard[i]);
            }
            assert!(loudest > 1e-3, "{kind} {more} {next} changes nothing");
        }
    }
}

/// One build holds its tracks and takes the finished sound another build made of
/// them on the same frames, as Studio's Live does with its workers.
#[test]
fn a_held_track_fed_from_another_build_sounds_the_same_and_starts_clean_again() {
    let song = r#"{"bpm":120,"tracks":{"A":{"fx":[{"fx":"paw:comp","id":"c","params":{"threshold_db":-30}},{"fx":"paw:drive","id":"d"}],"sends":{"H":-6}},"B":{"fx":[{"fx":"paw:trim","id":"t","params":{"duck_db":12,"threshold_db":-30},"key":{"track":"A"}}]}}, "returns":{"H":{"chain":[{"fx":"paw:reverb","id":"r"}]}},"master":{"fx":[{"fx":"paw:comp","id":"m"}],"ceiling_db":-1}}"#;
    let tone = noise(96 * BLOCK, 3, -12.0);
    let feed = |g: &mut crate::graph::Graph, i: usize, k: usize| {
        g.ext[i][..BLOCK].copy_from_slice(&tone[i % 2][k * BLOCK..(k + 1) * BLOCK]);
        g.ext[i][BLOCK..].copy_from_slice(&tone[1 - i % 2][k * BLOCK..(k + 1) * BLOCK]);
    };
    let (mut alone, mut worker, mut held) = (build(song).unwrap(), build(song).unwrap(), build(song).unwrap());
    let master = alone.outputs.iter().find(|o| o.kind == OutputKind::Master).unwrap().node;
    assert!(held.hold(0, true) && held.hold(1, true) && !held.hold(9, true));
    // What `tap` reads of B lags by its key's chain (162) and its own look-ahead (96).
    assert_eq!((held.tap_delay(1), held.tap_delay(9)), (258, 0));
    let mut heard = false;
    for k in 0..48 {
        for i in 0..2 {
            feed(&mut alone, i, k);
            feed(&mut worker, i, k);
        }
        alone.run();
        worker.run();
        for i in 0..2 {
            held.ext[i] = *worker.tap(i).unwrap();
        }
        held.run();
        assert_eq!(held.bufs[master], alone.bufs[master], "block {k}");
        heard |= alone.bufs[master].iter().any(|&v| v != 0.0);
    }
    assert!(heard);
    assert!(held.hold(0, false) && held.hold(1, false));
    let mut fresh = build(song).unwrap();
    fresh.seek(48 * BLOCK as i64);
    for k in 48..96 {
        for i in 0..2 {
            feed(&mut held, i, k);
            feed(&mut fresh, i, k);
        }
        held.run();
        fresh.run();
        for i in 0..2 {
            assert_eq!(held.tap(i).unwrap(), fresh.tap(i).unwrap(), "track {i}, block {k}");
        }
    }
}

/// Loads another song into a playing graph, as `paw_load` does.
fn edit(old: crate::graph::Graph, song: &str) -> crate::graph::Graph {
    let session = crate::session::read(&crate::json::parse(song).unwrap()).unwrap();
    let mut new = crate::graph::Graph::prepare(&session, Some(&old)).unwrap();
    new.adopt(old);
    new.room();
    new
}

/// Plays a song whose tracks hum low notes and loads `edits` while it plays.
/// Returns the master and its delay at the end.
fn played(first: &str, edits: &[(usize, &str)], heard: &[usize], blocks: usize) -> (Stereo, usize) {
    let mut g = build(first).unwrap();
    let mut out: Stereo = [Vec::new(), Vec::new()];
    for k in 0..blocks {
        for (at, song) in edits {
            if *at == k {
                g = edit(g, song);
            }
        }
        for (t, hz) in [55.0f64, 82.4, 110.0].iter().enumerate() {
            for c in 0..2 {
                for i in 0..BLOCK {
                    let time = (k * BLOCK + i) as f64 / 48000.0;
                    let v = if heard.contains(&t) { 0.15 * (std::f64::consts::TAU * hz * time + c as f64).sin() } else { 0.0 };
                    g.ext[t][c * BLOCK + i] = v as f32;
                }
            }
        }
        let before = allocations();
        g.run();
        assert_eq!(allocations(), before, "playing allocates");
        let master = g.outputs.iter().find(|o| o.kind == OutputKind::Master).unwrap().node;
        out[0].extend_from_slice(&g.bufs[master][..BLOCK]);
        out[1].extend_from_slice(&g.bufs[master][BLOCK..]);
    }
    (out, g.latency)
}

/// The largest step and the quietest 10 ms from sample `from` on, with where.
fn worst(x: &Stereo, from: usize) -> ((f32, usize, usize), (f32, usize, usize)) {
    let (mut step, mut quiet) = ((0.0f32, 0, 0), (f32::MAX, 0, 0));
    for (c, x) in x.iter().enumerate() {
        for i in from..x.len() - 1 {
            let d = (x[i + 1] - x[i]).abs();
            if d > step.0 {
                step = (d, i + 1, c);
            }
        }
        // Two periods of the lowest note, so steady sound has a steady peak.
        for i in (from..x.len() - 1746).step_by(48) {
            let peak = x[i..i + 1746].iter().fold(0.0f32, |m, v| m.max(v.abs()));
            if peak < quiet.0 {
                quiet = (peak, i, c);
            }
        }
    }
    (step, quiet)
}

#[test]
fn an_edit_that_changes_a_delay_during_play_neither_gaps_nor_clicks() {
    let song = |fx: &str| format!(r#"{{"sound":2,"bpm":120,"tracks":{{"Tone":{{}},"Edited":{{"fx":[{fx}]}},"Pad":{{"fx":[{{"fx":"paw:trim","id":"p"}}]}}}},"master":{{"mix":"core","ceiling_db":-1,"limiter":"true_peak"}}}}"#);
    // Automatic level off: its running estimate takes seconds to settle, as after any edit.
    let minimum = r#"{"fx":"paw:eq","id":"e","auto_level":false,"params":{"bands":[{"id":"b","hz":100,"db":-6,"q":0.7}]}}"#;
    let linear = r#"{"fx":"paw:eq","id":"e","auto_level":false,"params":{"phase":"linear","bands":[{"id":"b","hz":100,"db":-6,"q":0.7}]}}"#;
    let ranged = r#"{"fx":"paw:trim","id":"r","params":{"gain_db":-4},"ranges":[{"id":"a","hi_hz":300}]}"#;
    let chain = format!(r#"{minimum},{{"fx":"paw:comp","id":"c","auto_level":false}},{{"fx":"paw:smooth","id":"s","auto_level":false}},{{"fx":"paw:limit","id":"l"}}"#);
    let cases = [
        ("add a linear EQ", "", linear),
        ("remove a linear EQ", linear, ""),
        ("EQ to linear phase", minimum, linear),
        ("EQ from linear phase", linear, minimum),
        ("add a range", "", ranged),
        ("remove a range", ranged, ""),
        ("add a chain", "", chain.as_str()),
        ("clear a chain", chain.as_str(), ""),
        ("add before a delayed tool", linear, &format!("{ranged},{linear}")),
    ];
    let (at, blocks) = (300, 900);
    for (name, a, b) in cases {
        let (a, b) = (song(a), song(b));
        // The tone on an untouched track, the tone on the edited one, and all three.
        for heard in [&[0][..], &[1], &[0, 1, 2]] {
            let (edited, latency) = played(&a, &[(at, b.as_str())], heard, blocks);
            let (steady_a, _) = played(&a, &[], heard, blocks);
            let (fresh, fresh_latency) = played(&b, &[], heard, blocks);
            let (before, after) = (worst(&steady_a, 20000), worst(&fresh, 40000));
            let (step, quiet) = worst(&edited, at * BLOCK - BLOCK);
            // A 10 ms cross-over adds at most the difference of the two over its length.
            let fade = 2.0 * edited.iter().flatten().fold(0.0f32, |m, v| m.max(v.abs())) / 480.0;
            let bar = |i: usize| 1.0 + i as f64 / 96000.0;
            assert!(step.0 <= 1.1 * before.0 .0.max(after.0 .0) + fade, "{name}, tracks {heard:?}: a step of {} at sample {} channel {} bar {:.3}; unedited {} and {}", step.0, step.1, step.2, bar(step.1), before.0 .0, after.0 .0);
            assert!(quiet.0 >= 0.6 * before.1 .0.min(after.1 .0), "{name}, tracks {heard:?}: down to {} at sample {} channel {} bar {:.3}; unedited {} and {}", quiet.0, quiet.1, quiet.2, bar(quiet.1), before.1 .0, after.1 .0);
            // Once it has crossed over it is the edited song, later only by the delay that was kept.
            let kept = latency - fresh_latency;
            let off = (60000..blocks * BLOCK).map(|i| ((edited[0][i] - fresh[0][i - kept]).abs().max((edited[1][i] - fresh[1][i - kept]).abs()), i)).fold((0.0, 0), |m, d| if d.0 > m.0 { d } else { m });
            assert!(off.0 < 2e-4, "{name}, tracks {heard:?}: {} from a fresh load at sample {} bar {:.3}", off.0, off.1, bar(off.1));
        }
    }
    // A second edit while the first is still crossing over.
    let (a, b, c) = (song(""), song(linear), song(&format!("{linear},{ranged}")));
    for gap in [1, 20, 80] {
        let (edited, latency) = played(&a, &[(at, b.as_str()), (at + gap, c.as_str())], &[0, 1, 2], blocks);
        let (fresh, fresh_latency) = played(&c, &[], &[0, 1, 2], blocks);
        let loud = worst(&played(&a, &[], &[0, 1, 2], blocks).0, 20000).0 .0;
        let step = worst(&edited, at * BLOCK).0;
        assert!(step.0 <= 1.1 * loud + 0.4 / 480.0, "edits {gap} blocks apart: a step of {} at sample {}", step.0, step.1);
        let kept = latency - fresh_latency;
        assert!((60000..blocks * BLOCK).all(|i| (edited[0][i] - fresh[0][i - kept]).abs() < 2e-4), "edits {gap} blocks apart end elsewhere");
    }
}
