//! "ranges" of any tool: the tool is given only what lies in up to six ranges of
//! frequencies, and what it changes there is put back onto the whole sound. The
//! rest passes as it was, and a tool that changes nothing passes every sample.
//! The tool hears every range whole, whatever its "wet", so what drives
//! dynamics and saturation does not depend on it. One linear-phase filter cuts
//! the ranges; with two or more of them a second one gives each range its share
//! of what the tool changed. Both are responses worked out from the wanted gain,
//! windowed (J. F. Kaiser, "Nonrecursive digital filter design
//! using the I0-sinh window function", 1974) and run as the partitioned
//! convolution of the cabinet.

use crate::json::Value;
use crate::math::{cos, log10, sqrt, PI};
use crate::tool::{CHUNK, RATE};
use crate::tools::cabinet::conv::{Convolver, Taps};
use crate::tools::multiband::crossover::fft::Fft;
#[cfg(test)]
use crate::tools::reverb::space::planted::{planted, Fault};
use std::cell::RefCell;
use std::rc::Rc;

pub const MOST: usize = 6;
const TAPS: usize = 4095;
/// What each filter adds to the delay of a tool.
pub const DELAY: usize = TAPS / 2;
/// Points the wanted gain is taken at.
const GRID: usize = 16384;
const BETA: f64 = 8.0;
/// Samples over which the amount and solo move.
const MOVE: f32 = 480.0;
/// The blocks a changed response is prepared in.
const BLOCK: i64 = 128;

#[derive(Clone, Debug, PartialEq)]
pub struct Range {
    pub id: String,
    /// At 20 the range goes down to the bottom, without an edge.
    pub lo_hz: f64,
    /// At 20000 the range goes up to the top.
    pub hi_hz: f64,
    pub wet: f64,
    /// Width of each edge in octaves, centred on its frequency.
    pub edge_oct: f64,
    pub solo: bool,
}

impl Range {
    fn weight(&self, hz: f64) -> f64 {
        let rise = |edge: f64| {
            let x = log10(hz / edge) / log10(2.0) / self.edge_oct + 0.5;
            if x <= 0.0 {
                0.0
            } else if x >= 1.0 {
                1.0
            } else {
                0.5 - 0.5 * cos(PI * x)
            }
        };
        let low = if self.lo_hz <= 20.0 { 1.0 } else { rise(self.lo_hz) };
        let high = if self.hi_hz >= 20_000.0 { 1.0 } else { 1.0 - rise(self.hi_hz) };
        low * high
    }
}

/// The "ranges" of a stage.
pub fn read(v: &Value, what: &str) -> Result<Vec<Range>, String> {
    let list = match v {
        Value::Null => return Ok(Vec::new()),
        Value::Arr(a) if a.len() <= MOST => a,
        _ => return Err(format!("{what}: ranges is a list of at most {MOST}")),
    };
    let mut out: Vec<Range> = Vec::new();
    for item in list {
        let id = item.get("id").str().filter(|s| !s.is_empty()).ok_or_else(|| format!("{what}: every range needs an id"))?.to_string();
        if out.iter().any(|r| r.id == id) {
            return Err(format!("{what}: two ranges are called '{id}'"));
        }
        for (key, _) in item.obj() {
            if !matches!(key.as_str(), "id" | "lo_hz" | "hi_hz" | "wet" | "edge_oct" | "solo") {
                return Err(format!("{what}: unknown range field '{key}'; valid: id, lo_hz, hi_hz, wet, edge_oct, solo"));
            }
        }
        let number = |name: &str, default: f64, min: f64, max: f64| {
            let given = item.get(name);
            let x = if given.is_null() { default } else { given.num().ok_or_else(|| format!("{what}: range {name} must be a number"))? };
            if x >= min && x <= max {
                Ok(x)
            } else {
                Err(format!("{what}: range {name} must be between {min} and {max}"))
            }
        };
        let solo = item.get("solo");
        let range = Range {
            lo_hz: number("lo_hz", 20.0, 20.0, 20_000.0)?,
            hi_hz: number("hi_hz", 20_000.0, 20.0, 20_000.0)?,
            wet: number("wet", 1.0, 0.0, 1.0)?,
            edge_oct: number("edge_oct", 0.33, 0.1, 2.0)?,
            solo: if solo.is_null() { false } else { solo.bool().ok_or_else(|| format!("{what}: range solo is true or false"))? },
            id,
        };
        if range.hi_hz <= range.lo_hz {
            return Err(format!("{what}: range hi_hz must be above lo_hz"));
        }
        out.push(range);
    }
    Ok(out)
}

struct Design {
    /// Cuts out what the tool hears.
    cut: [Vec<f32>; 2],
    /// Each range's share of the change, against the largest; empty with fewer
    /// than two ranges, where there is nothing to share out.
    share: [Vec<f32>; 2],
    /// The largest wet amount.
    amount: f32,
    /// 1 when a range is soloed: only the ranges are heard.
    alone: f32,
}

thread_local! {
    /// The window every design is cut with, and the last few designs. Every edit while the song
    /// plays builds its ranges again, on the audio thread.
    static WINDOW: Vec<f64> = window();
    static DESIGNS: RefCell<Vec<(Vec<u64>, Rc<Design>)>> = const { RefCell::new(Vec::new()) };
}

/// Designs kept: the stages of a song and a step or two of a change.
const KEPT: usize = 12;

/// The modified Bessel function of order zero.
fn bessel(x: f64) -> f64 {
    let (mut sum, mut term) = (1.0, 1.0);
    for k in 1..40 {
        term *= (x / (2.0 * k as f64)) * (x / (2.0 * k as f64));
        sum += term;
    }
    sum
}

/// The linear-phase filter of a gain over frequency.
fn filter_of(gain: impl Fn(f64) -> f64) -> [Vec<f32>; 2] {
    let (mut re, mut im) = (vec![0.0f32; GRID], vec![0.0f32; GRID]);
    for k in 0..=GRID / 2 {
        let at = gain(k as f64 * RATE / GRID as f64) as f32;
        re[k] = at;
        re[(GRID - k) % GRID] = at;
    }
    Fft::new(GRID).run(&mut re, &mut im);
    let taps: Vec<f32> = WINDOW.with(|window| (0..TAPS).map(|i| (re[(i as i64 - DELAY as i64).rem_euclid(GRID as i64) as usize] as f64 / GRID as f64 * window[i]) as f32).collect());
    [taps.clone(), taps]
}

fn window() -> Vec<f64> {
    let top = bessel(BETA);
    (0..TAPS)
        .map(|i| {
            let x = (i as i64 - DELAY as i64) as f64 / DELAY as f64;
            bessel(BETA * sqrt((1.0 - x * x).max(0.0))) / top
        })
        .collect()
}

/// The design of these ranges, from those kept or worked out.
fn kept(ranges: &[Range]) -> Rc<Design> {
    let key: Vec<u64> = ranges.iter().flat_map(|r| [r.lo_hz.to_bits(), r.hi_hz.to_bits(), r.wet.to_bits(), r.edge_oct.to_bits(), u64::from(r.solo)]).collect();
    DESIGNS.with(|designs| {
        let designs = &mut *designs.borrow_mut();
        if let Some((_, found)) = designs.iter().find(|(k, _)| *k == key) {
            return found.clone();
        }
        let made = Rc::new(design(ranges));
        if designs.len() == KEPT {
            designs.remove(0);
        }
        designs.push((key, made.clone()));
        made
    })
}

fn design(ranges: &[Range]) -> Design {
    let soloed = ranges.iter().any(|r| r.solo);
    let used = || ranges.iter().filter(move |r| r.solo || !soloed);
    let amount = used().fold(0.0, |a: f64, r| a.max(r.wet));
    // Ranges that meet add up to one. Returns how much of a frequency is in the
    // ranges, and the sum of their wet amounts there, none past its own.
    let at = |hz: f64| {
        let (mut inside, mut wet, mut most) = (0.0, 0.0, 0.0f64);
        for r in used() {
            let w = r.weight(hz);
            if w > 0.0 {
                inside += w;
                wet += w * r.wet;
                most = most.max(r.wet);
            }
        }
        (f64::min(inside, 1.0), f64::min(wet, most))
    };
    let cut = filter_of(|hz| at(hz).0);
    // What the tool adds outside the ranges is heard at the largest amount.
    let share = if ranges.len() < 2 {
        [Vec::new(), Vec::new()]
    } else {
        filter_of(|hz| {
            let (inside, wet) = at(hz);
            if amount > 0.0 { (wet + (1.0 - inside) * amount) / amount } else { 1.0 }
        })
    };
    Design { cut, share, amount: amount as f32, alone: if soloed { 1.0 } else { 0.0 } }
}

fn source(taps: &[Vec<f32>; 2]) -> Taps<'_> {
    Taps { source: taps, start: 0, len: TAPS, gain: 1.0 }
}

/// One of the two filters: its response, and the one it is changing to.
struct Filter {
    conv: Convolver,
    now: [Vec<f32>; 2],
    /// A change waiting for the one under way to finish, while `pending`. Kept
    /// after that, so nothing is freed while playing.
    next: [Vec<f32>; 2],
    pending: bool,
    /// Whether `now` is prepared. A build that only hands its response over never needs it.
    ready: bool,
}

impl Filter {
    fn new(taps: [Vec<f32>; 2]) -> Filter {
        Filter { conv: Convolver::new(TAPS), now: taps, next: [Vec::new(), Vec::new()], pending: false, ready: false }
    }

    /// Takes the response of a fresh build. `also` asks for a change even when
    /// the response is the same.
    fn retarget(&mut self, new: &mut Filter, also: bool) {
        core::mem::swap(&mut self.next, &mut new.now);
        self.pending = also || self.next != self.now;
    }

    fn take_next(&mut self) {
        core::mem::swap(&mut self.now, &mut self.next);
        self.pending = false;
    }

    /// Forgets all sound; true when a waiting response was taken up.
    fn forget(&mut self) -> bool {
        let dropped = self.conv.reset();
        let took = self.pending;
        if took {
            self.take_next();
        }
        if took || dropped {
            self.conv.set(&source(&self.now));
            self.ready = true;
        }
        took
    }

    /// Filters the first `n` samples of `piece`, at position `pos`; true when a
    /// waiting response was taken up.
    fn run(&mut self, piece: &mut [[f32; CHUNK]; 2], n: usize, pos: i64) -> bool {
        if !self.ready {
            self.conv.set(&source(&self.now));
            self.ready = true;
        }
        let silent = piece[0][..n].iter().chain(&piece[1][..n]).all(|&v| v == 0.0);
        if silent && self.conv.silent() {
            let took = self.pending;
            if took {
                self.take_next();
                self.conv.set(&source(&self.now));
            }
            return took;
        }
        let mut took = false;
        #[cfg(test)]
        if self.pending && planted(Fault::Uneven) {
            self.take_next();
            self.conv.set(&source(&self.now));
            took = true;
        }
        if self.pending && self.conv.change(TAPS) {
            self.take_next();
            took = true;
        }
        for i in 0..n {
            let at = pos + i as i64;
            if self.conv.changing() && at.rem_euclid(BLOCK) == 0 {
                self.conv.work(&source(&self.now));
            }
            let y = self.conv.tick(at, [piece[0][i], piece[1][i]]);
            piece[0][i] = y[0];
            piece[1][i] = y[1];
        }
        took
    }
}

pub struct Ranges {
    cut: Filter,
    share: Option<Filter>,
    /// The largest wet and the solo switch in use, and those the next cut brings.
    goal: [f32; 2],
    next_goal: [f32; 2],
    /// The whole sound, held back by the cut and the tool.
    whole: [Vec<f32>; 2],
    at: usize,
    /// What the share filter leaves as it is, held back to meet it.
    plain: Vec<[f32; 2]>,
    plain_at: usize,
    /// Key input of each slot, held back by the filter to meet the tool's.
    keys: Vec<Vec<[f32; 2]>>,
    key_at: usize,
    amount: f32,
    alone: f32,
}

fn towards(x: f32, goal: f32) -> f32 {
    x + (goal - x).clamp(-1.0 / MOVE, 1.0 / MOVE)
}

impl Ranges {
    pub fn new(ranges: &[Range], tool_latency: usize, slots: usize) -> Ranges {
        let design = kept(ranges);
        let held = DELAY + tool_latency;
        let share = (ranges.len() > 1).then(|| Filter::new(design.share.clone()));
        Ranges {
            cut: Filter::new(design.cut.clone()),
            plain: vec![[0.0; 2]; if share.is_some() { DELAY } else { 0 }],
            share,
            goal: [design.amount, design.alone],
            next_goal: [design.amount, design.alone],
            amount: design.amount,
            alone: design.alone,
            whole: [vec![0.0; held], vec![0.0; held]],
            at: 0,
            plain_at: 0,
            keys: (0..slots).map(|_| vec![[0.0; 2]; DELAY]).collect(),
            key_at: 0,
        }
    }

    /// What the filter after the tool adds to the delay; none with one range.
    pub fn after(&self) -> usize {
        self.plain.len()
    }

    /// Takes the ranges of `new`, a fresh build of the same stage, and keeps the
    /// sound held.
    pub fn retarget(&mut self, new: &mut Ranges) {
        self.next_goal = new.goal;
        self.cut.retarget(&mut new.cut, self.next_goal != self.goal);
        if let (Some(share), Some(new)) = (&mut self.share, &mut new.share) {
            share.retarget(new, false);
        }
    }

    /// Forgets what the filters and the keys held, but not the untouched sound.
    pub fn forget(&mut self) {
        #[cfg(test)]
        if planted(Fault::Leftover) {
            return;
        }
        if self.cut.forget() {
            self.goal = self.next_goal;
        }
        if let Some(share) = &mut self.share {
            share.forget();
        }
        self.keys.iter_mut().for_each(|k| k.fill([0.0; 2]));
        [self.amount, self.alone] = self.goal;
    }

    pub fn reset(&mut self) {
        self.forget();
        self.whole.iter_mut().for_each(|c| c.fill(0.0));
        self.plain.fill([0.0; 2]);
        self.at = 0;
        self.plain_at = 0;
        self.key_at = 0;
    }

    /// The untouched sound of this piece, in time with what comes out of the tool.
    pub fn hold(&mut self, piece: &[[f32; CHUNK]; 2], whole: &mut [[f32; CHUNK]; 2], n: usize) {
        let len = self.whole[0].len();
        for i in 0..n {
            for c in 0..2 {
                whole[c][i] = core::mem::replace(&mut self.whole[c][self.at], piece[c][i]);
            }
            self.at = if self.at + 1 == len { 0 } else { self.at + 1 };
        }
    }

    /// Cuts the first `n` samples of `piece`, at input position `pos`, down to
    /// what lies in the ranges.
    pub fn split(&mut self, piece: &mut [[f32; CHUNK]; 2], n: usize, pos: i64) {
        if self.cut.run(piece, n, pos) {
            self.goal = self.next_goal;
        }
    }

    pub fn delay_keys(&mut self, keys: &mut [Option<[f32; CHUNK * 2]>], n: usize) {
        #[cfg(test)]
        if planted(Fault::Late) {
            return;
        }
        for (key, ring) in keys.iter_mut().zip(&mut self.keys) {
            let Some(key) = key else { continue };
            for i in 0..n {
                let slot = &mut ring[(self.key_at + i) % DELAY];
                let held = core::mem::replace(slot, [key[i], key[CHUNK + i]]);
                (key[i], key[CHUNK + i]) = (held[0], held[1]);
            }
        }
        self.key_at = (self.key_at + n) % DELAY;
    }

    /// Puts what the tool did to its part back onto the whole. `part` is what
    /// it was given, in time with `wet`, what it made of that. `base` gets the
    /// same without the tool's change.
    pub fn join(&mut self, whole: &[[f32; CHUNK]; 2], part: &[[f32; CHUNK]; 2], wet: &mut [[f32; CHUNK]; 2], base: &mut [[f32; CHUNK]; 2], n: usize) {
        for i in 0..n {
            self.amount = towards(self.amount, self.goal[0]);
            self.alone = towards(self.alone, self.goal[1]);
            for c in 0..2 {
                base[c][i] = if self.alone == 0.0 { whole[c][i] } else { whole[c][i] + self.alone * (part[c][i] - whole[c][i]) };
                wet[c][i] = base[c][i] + self.amount * (wet[c][i] - part[c][i]);
            }
        }
    }

    /// Gives each range its share of the change: `wet` against `plain`, the same
    /// without it, both at position `pos`. `wet` gets the result, `after` later.
    pub fn weigh(&mut self, plain: &[[f32; CHUNK]; 2], wet: &mut [[f32; CHUNK]; 2], n: usize, pos: i64) {
        let Some(share) = &mut self.share else { return };
        for c in 0..2 {
            for i in 0..n {
                wet[c][i] -= plain[c][i];
            }
        }
        share.run(wet, n, pos);
        self.later(plain, wet, n);
    }

    /// Adds `plain`, `after` samples late, to `out`.
    fn later(&mut self, plain: &[[f32; CHUNK]; 2], out: &mut [[f32; CHUNK]; 2], n: usize) {
        for i in 0..n {
            let held = core::mem::replace(&mut self.plain[self.plain_at], [plain[0][i], plain[1][i]]);
            out[0][i] += held[0];
            out[1][i] += held[1];
            self.plain_at = if self.plain_at + 1 == self.plain.len() { 0 } else { self.plain_at + 1 };
        }
    }

    /// The untouched sound of a tool that is left alone, `after` samples late.
    pub fn rest(&mut self, sound: &mut [[f32; CHUNK]; 2], n: usize) {
        if self.share.is_some() {
            let plain = *sound;
            sound.iter_mut().for_each(|c| c.fill(0.0));
            self.later(&plain, sound, n);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::{Graph, BLOCK};
    use crate::testkit::{build, max_difference, noise, render, sine, stereo, Options, Stereo};
    use crate::tools::reverb::space::planted::plant;

    const N: usize = 48_000;
    /// Past the filter's fill.
    const SETTLED: usize = 8192;
    const MID: &str = r#"[{"id":"a","lo_hz":1000,"hi_hz":4000}]"#;
    const TWO: &str = r#"[{"id":"a","lo_hz":1000,"hi_hz":4000},{"id":"b","lo_hz":8000,"wet":0.5}]"#;

    fn song(kind: &str, params: &str, ranges: &str, extra: &str) -> String {
        let ranges = if ranges.is_empty() { String::new() } else { format!(r#","ranges":{ranges}"#) };
        let extra = if extra.is_empty() { String::new() } else { format!(",{extra}") };
        format!(r#"{{"bpm":120,"tracks":{{"T":{{"fx":[{{"fx":"{kind}","id":"x","params":{params}{ranges}{extra}}}]}},"K":{{}}}}}}"#)
    }

    fn run(song: &str, inputs: &[(&str, &Stereo)], start: usize, frames: usize) -> Stereo {
        render(song, inputs, frames, Options { start, ..Options::default() }).unwrap().post("T").clone()
    }

    fn after(x: &Stereo, from: usize) -> Stereo {
        [x[0][from..].to_vec(), x[1][from..].to_vec()]
    }

    fn quieter(ranges: &str) -> String {
        song("paw:trim", r#"{"gain_db":-12}"#, ranges, "")
    }

    fn gain_at(ranges: &str, hz: f64) -> f64 {
        let x = sine(N, hz, -6.0);
        let y = run(&quieter(ranges), &[("T", &x)], 0, N);
        let peak = |s: &Stereo| s[0][SETTLED..N - SETTLED].iter().fold(0.0f32, |a, v| a.max(v.abs()));
        (peak(&y) / peak(&x)) as f64
    }

    #[test]
    fn a_tool_that_changes_nothing_passes_every_sample() {
        plant(Fault::None);
        let x = noise(N, 2, -6.0);
        let ranges = r#"[{"id":"a","lo_hz":300,"hi_hz":3000,"wet":0.7},{"id":"b","lo_hz":6000,"wet":0.3}]"#;
        for (kind, params, extra) in [("paw:trim", "{}", ""), ("paw:eq", r#"{"phase":"linear"}"#, ""), ("paw:trim", "{}", r#""scope":"attack""#), ("paw:trim", "{}", r#""scope":"sustain""#)] {
            let y = run(&song(kind, params, ranges, extra), &[("T", &x)], 0, N);
            assert_eq!(max_difference(&y, &x).0, 0.0, "{kind} {extra}");
        }
        // The check fails a tool that does change something.
        let y = run(&quieter(ranges), &[("T", &x)], 0, N);
        assert!(max_difference(&y, &x).0 > 0.01);
    }

    #[test]
    fn only_the_ranges_change_by_their_amounts() {
        let full = db(-12.0);
        for hz in [80.0, 200.0, 12_000.0] {
            assert!((gain_at(MID, hz) - 1.0).abs() < 2e-3, "{hz} Hz moved: {}", gain_at(MID, hz));
        }
        assert!((gain_at(MID, 2000.0) - full).abs() < 2e-3);
        let half = r#"[{"id":"a","lo_hz":1000,"hi_hz":4000,"wet":0.5}]"#;
        assert!((gain_at(half, 2000.0) - (1.0 + 0.5 * (full - 1.0))).abs() < 2e-3);
        // Each range has its own amount.
        let two = r#"[{"id":"a","lo_hz":100,"hi_hz":400},{"id":"b","lo_hz":2000,"hi_hz":8000,"wet":0.25}]"#;
        assert!((gain_at(two, 200.0) - full).abs() < 2e-3, "{}", gain_at(two, 200.0));
        assert!((gain_at(two, 4000.0) - (1.0 + 0.25 * (full - 1.0))).abs() < 0.02, "{}", gain_at(two, 4000.0));
        assert!((gain_at(two, 900.0) - 1.0).abs() < 2e-3, "{}", gain_at(two, 900.0));
        // Without ranges the same effect changes what should be left alone.
        assert!((gain_at("", 200.0) - 1.0).abs() > 0.5);
    }

    fn db(v: f64) -> f64 {
        crate::math::db_to_lin(v)
    }

    #[test]
    fn ranges_that_meet_are_all_of_it() {
        let x = noise(N, 4, -12.0);
        let whole = run(&quieter(""), &[("T", &x)], 0, N);
        let with = |ranges: &str| max_difference(&after(&run(&quieter(ranges), &[("T", &x)], 0, N), SETTLED), &after(&whole, SETTLED)).0;
        let meet = with(r#"[{"id":"a","hi_hz":1000},{"id":"b","lo_hz":1000}]"#);
        assert!(meet < 2e-4, "{meet}");
        assert!(with(r#"[{"id":"a","hi_hz":800},{"id":"b","lo_hz":1300}]"#) > 0.01, "a gap shows");
    }

    #[test]
    fn a_soloed_range_is_all_that_is_heard() {
        let solo = r#"[{"id":"a","lo_hz":1000,"hi_hz":4000,"solo":true},{"id":"b","lo_hz":8000}]"#;
        let kept = |hz: f64| {
            let x = sine(N, hz, -6.0);
            let y = run(&song("paw:trim", "{}", solo, ""), &[("T", &x)], 0, N);
            y[0][SETTLED..N - SETTLED].iter().fold(0.0f32, |a, v| a.max(v.abs())) as f64 / db(-6.0)
        };
        assert!((kept(2000.0) - 1.0).abs() < 2e-3, "{}", kept(2000.0));
        assert!(kept(200.0) < 2e-3 && kept(12_000.0) < 2e-3, "{} {}", kept(200.0), kept(12_000.0));
        // Without the solo the rest is heard.
        let x = sine(N, 200.0, -6.0);
        let open = run(&song("paw:trim", "{}", r#"[{"id":"a","lo_hz":1000,"hi_hz":4000}]"#, ""), &[("T", &x)], 0, N);
        assert_eq!(max_difference(&open, &x).0, 0.0);
    }

    /// Plays `blocks` of `x` from song position `from` and returns track T.
    fn play(g: &mut Graph, x: &Stereo, from: usize, blocks: usize) -> Stereo {
        let out = g.outputs.iter().position(|o| o.name == "T").unwrap();
        let input = g.inputs.iter().position(|i| i.name == "T").unwrap();
        let mut y = [Vec::with_capacity(blocks * BLOCK), Vec::with_capacity(blocks * BLOCK)];
        for b in 0..blocks {
            for c in 0..2 {
                for i in 0..BLOCK {
                    g.ext[input][c * BLOCK + i] = x[c].get(from + b * BLOCK + i).copied().unwrap_or(0.0);
                }
            }
            g.run();
            let node = g.outputs[out].node;
            y[0].extend_from_slice(&g.bufs[node][..BLOCK]);
            y[1].extend_from_slice(&g.bufs[node][BLOCK..]);
        }
        y
    }

    #[test]
    fn a_jump_leaves_nothing_behind_and_matches_a_straight_run() {
        for ranges in [MID, TWO] {
        let song = song("paw:trim", r#"{"gain_db":-12}"#, ranges, "");
        let x = noise(N, 5, -12.0);
        let jumped = |fault: Fault| {
            plant(fault);
            let mut used = build(&song).unwrap();
            used.seek(0);
            play(&mut used, &noise(N, 9, 0.0), 0, 100);
            used.seek(10_000);
            let a = play(&mut used, &x, 10_000, 120);
            plant(Fault::None);
            let mut fresh = build(&song).unwrap();
            fresh.seek(10_000);
            max_difference(&a, &play(&mut fresh, &x, 10_000, 120))
        };
        assert_eq!(jumped(Fault::None).0, 0.0);
        assert!(jumped(Fault::Leftover).0 > 0.0, "what a reset leaves behind shows");
        let straight = run(&song, &[("T", &x)], 0, N);
        let started = run(&song, &[("T", &x)], 10_001, N - 10_001);
        let tail = [straight[0][10_001..].to_vec(), straight[1][10_001..].to_vec()];
        assert_eq!(max_difference(&after(&started, SETTLED), &after(&tail, SETTLED)).0, 0.0);
        }
    }

    #[test]
    fn a_key_stays_in_time_with_the_part() {
        let ducked = |ranges: &str, fault: Fault| {
            plant(fault);
            let x = noise(N, 6, -12.0);
            let beat = stereo(N, |i| if i % 12_000 < 3000 { (0.5, 0.5) } else { (0.0, 0.0) });
            let song = song("paw:trim", r#"{"duck_db":24}"#, ranges, r#""key":{"track":"K"}"#);
            let y = run(&song, &[("T", &x), ("K", &beat)], 0, N);
            plant(Fault::None);
            y
        };
        let whole = ducked("", Fault::None);
        let ranged = |fault| max_difference(&after(&ducked(r#"[{"id":"a"}]"#, fault), SETTLED), &after(&whole, SETTLED)).0;
        assert!(ranged(Fault::None) < 2e-4, "{}", ranged(Fault::None));
        assert!(ranged(Fault::Late) > 0.01, "a key that is early shows");
    }

    #[test]
    fn a_change_while_playing_fades_in_without_memory_or_clicks() {
        for (from, to) in [
            (MID, r#"[{"id":"a","lo_hz":100,"hi_hz":400,"wet":0.5}]"#),
            (TWO, r#"[{"id":"a","lo_hz":100,"hi_hz":400},{"id":"b","lo_hz":8000,"wet":0.2}]"#),
        ] {
        let narrow = quieter(from);
        let wide = quieter(to);
        let x = sine(1 << 17, 220.0, -6.0);
        let step = |y: &Stereo| y[0].windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0f32, f32::max);
        // The sound after the change, and what playing it asked for.
        let change = |fault: Fault| {
            plant(fault);
            let mut old = build(&narrow).unwrap();
            old.seek(0);
            play(&mut old, &x, 0, 100);
            let mut changed = build(&wide).unwrap();
            changed.adopt(old);
            let mut y = [Vec::with_capacity(400 * BLOCK), Vec::with_capacity(400 * BLOCK)];
            let input = changed.inputs.iter().position(|i| i.name == "T").unwrap();
            let out = changed.outputs.iter().position(|o| o.name == "T").unwrap();
            let before = crate::graph_tests::allocations();
            for b in 100..500 {
                for c in 0..2 {
                    changed.ext[input][c * BLOCK..(c + 1) * BLOCK].copy_from_slice(&x[c][b * BLOCK..(b + 1) * BLOCK]);
                }
                changed.run();
                let node = changed.outputs[out].node;
                y[0].extend_from_slice(&changed.bufs[node][..BLOCK]);
                y[1].extend_from_slice(&changed.bufs[node][BLOCK..]);
            }
            let asked = crate::graph_tests::allocations() - before;
            plant(Fault::None);
            (y, asked)
        };
        let needed = step(&x) + 0.001;
        let (y, asked) = change(Fault::None);
        assert_eq!(asked, 0);
        assert!(step(&y) < needed, "a step of {}", step(&y));
        assert!(step(&change(Fault::Uneven).0) > needed, "a change without the fade shows");
        // Once faded in it is the new ranges, to the bit.
        let mut fresh = build(&wide).unwrap();
        fresh.seek(0);
        let want = play(&mut fresh, &x, 0, 500);
        let from = y[0].len() - 8192;
        assert_eq!(max_difference(&after(&y, from), &after(&want, 100 * BLOCK + from)).0, 0.0);
        }
    }

    /// The level of one frequency over the settled part of the left side.
    fn tone(y: &Stereo, hz: f64) -> f64 {
        let (mut re, mut im) = (0.0, 0.0);
        let span = SETTLED..N - SETTLED;
        for i in span.clone() {
            let a = 2.0 * std::f64::consts::PI * hz * i as f64 / 48_000.0;
            re += y[0][i] as f64 * a.cos();
            im += y[0][i] as f64 * a.sin();
        }
        2.0 * (re * re + im * im).sqrt() / span.len() as f64
    }

    /// A quiet tone in one range and a loud one in another, through one tool.
    /// How much of its change the loud range keeps must not move what the tool
    /// does to the quiet one.
    #[test]
    fn wet_does_not_change_what_drives_dynamics_and_saturation() {
        plant(Fault::None);
        let (low, high) = (sine(N, 220.0, -30.0), sine(N, 4000.0, -6.0));
        let x = stereo(N, |i| (low[0][i] + high[0][i], low[1][i] + high[1][i]));
        for (kind, params) in [("paw:comp", r#"{"threshold_db":-30,"ratio":6}"#), ("paw:drive", r#"{"drive_db":24}"#)] {
            let with = |wet: f64| {
                let ranges = format!(r#"[{{"id":"a","lo_hz":100,"hi_hz":500}},{{"id":"b","lo_hz":2000,"hi_hz":8000,"wet":{wet}}}]"#);
                run(&song(kind, params, &ranges, r#""auto_level":false"#), &[("T", &x)], 0, N)
            };
            let (full, quarter, none) = (with(1.0), with(0.25), with(0.0));
            // The tool does act on the quiet tone, because of the loud one.
            assert!((tone(&full, 220.0) / tone(&x, 220.0) - 1.0).abs() > 0.2, "{kind} leaves the quiet tone alone");
            for (y, wet) in [(&quarter, 0.25), (&none, 0.0)] {
                // The second filter's ripple, magnified by the deep reduction,
                // is under 0.3 percent; a tool that hears the wet moves it by
                // more than half.
                let moved = (tone(y, 220.0) / tone(&full, 220.0) - 1.0).abs();
                assert!(moved < 1e-2, "{kind}, wet {wet}: the other range moved by {moved}");
                // The loud tone keeps that share of its change.
                let want = tone(&x, 4000.0) + wet * (tone(&full, 4000.0) - tone(&x, 4000.0));
                assert!((tone(y, 4000.0) / want - 1.0).abs() < 2e-2, "{kind}, wet {wet}: {} for {want}", tone(y, 4000.0));
            }
        }
    }

    /// Track T with these stages, each `(tool, id, params, ranges, extra)`.
    fn chain(stages: &[(&str, &str, &str, &str, &str)]) -> String {
        let stages: Vec<String> = stages
            .iter()
            .map(|(kind, id, params, ranges, extra)| {
                let ranges = if ranges.is_empty() { String::new() } else { format!(r#","ranges":{ranges}"#) };
                format!(r#"{{"fx":"{kind}","id":"{id}","params":{params}{ranges},"auto_level":false{extra}}}"#)
            })
            .collect();
        format!(r#"{{"bpm":120,"tracks":{{"T":{{"fx":[{}]}}}}}}"#, stages.join(","))
    }

    #[test]
    fn effects_side_by_side_add_what_each_changed_in_the_same_sound() {
        plant(Fault::None);
        let x = noise(N, 8, -12.0);
        // Their delays differ: 36 and 2047 samples, two filters, and none.
        let drive = ("paw:drive", "d", r#"{"drive_db":24}"#, r#"[{"id":"r","lo_hz":100,"hi_hz":500}]"#, "");
        let comp = ("paw:comp", "c", r#"{"threshold_db":-40,"ratio":8}"#, TWO, "");
        let trim = ("paw:trim", "t", r#"{"gain_db":-6}"#, "", "");
        let beside = |s: (&'static str, &'static str, &'static str, &'static str, &'static str)| (s.0, s.1, s.2, s.3, r#","beside":true"#);
        let play = |song: &str| run(song, &[("T", &x)], 0, N);
        let alone = [drive, comp, trim].map(|s| play(&chain(&[s])));
        let wanted = |count: usize| stereo(N, |i| {
            let side = |c: usize| (x[c][i] as f64 + alone[..count].iter().map(|y| y[c][i] as f64 - x[c][i] as f64).sum::<f64>()) as f32;
            (side(0), side(1))
        });
        let off = |song: &str, count: usize| max_difference(&play(song), &wanted(count)).0;
        let two = off(&chain(&[drive, beside(comp)]), 2);
        let three = off(&chain(&[drive, beside(comp), beside(trim)]), 3);
        assert!(two < 1e-6 && three < 1e-6, "{two} {three}");
        // One after another is something else, and so is being a sample out.
        assert!(off(&chain(&[drive, comp]), 2) > 0.01);
        assert!(off(&chain(&[drive, comp, trim]), 3) > 0.01);
        let right = wanted(2);
        let late = stereo(N, |i| (right[0][i.saturating_sub(1)], right[1][i.saturating_sub(1)]));
        assert!(max_difference(&play(&chain(&[drive, beside(comp)])), &late).0 > 0.01);
        // What follows a group hears what the group made.
        let after = play(&chain(&[drive, beside(comp), ("paw:trim", "u", r#"{"gain_db":-6}"#, "", "")]));
        let half = db(-6.0) as f32;
        let quieter = stereo(N, |i| (right[0][i] * half, right[1][i] * half));
        assert!(max_difference(&after, &quieter).0 < 1e-6);
    }

    #[test]
    fn side_by_side_stages_that_change_nothing_pass_every_sample() {
        plant(Fault::None);
        let x = noise(N, 2, -6.0);
        let song = chain(&[("paw:trim", "a", "{}", MID, ""), ("paw:eq", "b", r#"{"phase":"linear"}"#, TWO, r#","beside":true"#), ("paw:trim", "c", "{}", "", r#","beside":true"#)]);
        assert_eq!(max_difference(&run(&song, &[("T", &x)], 0, N), &x).0, 0.0);
    }

    #[test]
    fn what_cannot_be_is_refused() {
        let first = chain(&[("paw:trim", "a", "{}", "", r#","beside":true"#)]);
        let error = build(&first).err().unwrap_or_default();
        assert!(error.contains("no built-in tool there"), "{error}");
        let wrong = chain(&[("paw:trim", "a", "{}", "", r#","beside":1"#)]);
        assert!(build(&wrong).err().unwrap_or_default().contains("true or false"));
        let seven: Vec<String> = (0..7).map(|i| format!(r#"{{"id":"r{i}"}}"#)).collect();
        for (ranges, why) in [
            (format!("[{}]", seven.join(",")), "at most 6"),
            (r#"[{"id":"a","lo_hz":500,"hi_hz":400}]"#.into(), "above lo_hz"),
            (r#"[{"id":"a","wet":2}]"#.into(), "between 0 and 1"),
            (r#"[{"id":"a","slope":2}]"#.into(), "unknown range field"),
            (r#"[{"id":"a"},{"id":"a"}]"#.into(), "two ranges"),
        ] {
            let error = build(&quieter(&ranges)).err().unwrap_or_default();
            assert!(error.contains(why), "{ranges}: {error}");
        }
    }
}
