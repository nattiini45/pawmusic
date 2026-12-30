//! `paw:multiband`: one to six bands, each a full compressor of its own with
//! its own key, automatic level, solo and bypass. A key on the tool, or a
//! linked group, is split like the sound, so each band hears its own range of
//! it. The split is in `crossover.rs`, the compressor in `dynamics.rs`.

#[path = "crossover.rs"]
pub mod crossover;
#[path = "splits.rs"]
mod splits;

use super::comp::dynamics::{follow_shift, gain32, settings, unit_controls, Line, Unit, FOLLOW, LOOK_LONG, LOOK_SHORT, MAKEUP, SHARED};
use crossover::{Bands, Design, Signal, BANDS, SPLITS};
use splits::{Probes, PROBES};

use crate::tool::{Auto, Control, Def, Group, Io, Params, Status, Tool, CHUNK, TURNS};

const SLOPE: usize = SPLITS;
const PHASE: usize = SPLITS + 1;
const LONG: usize = SPLITS + 2;
const LOOK: usize = SPLITS + 3;
const LINK: usize = SPLITS + 4;
const AUTO_SPLIT: usize = SPLITS + 5;
const SPLIT_FROM: usize = SPLITS + 6;
/// The first lane of the split probes, behind the whole tool's and the bands'.
const PROBE_LANE: usize = 1 + BANDS;

const LEVEL: usize = SHARED;
const MIX: usize = SHARED + 1;
const BYPASS: usize = SHARED + 2;
const SOLO: usize = SHARED + 3;
const SCOPE: usize = SHARED + 4;
const KEY_RANGE: usize = SHARED + 5;
const HEAR: usize = SHARED + 6;

const CONTROLS: &[Control] = &[
    Control::log("split1_hz", "Split 1", "Hz", 20.0, 20000.0, 150.0, 1.0, "Where band 1 ends and band 2 begins."),
    Control::log("split2_hz", "Split 2", "Hz", 20.0, 20000.0, 2500.0, 1.0, "Where band 2 ends and band 3 begins."),
    Control::log("split3_hz", "Split 3", "Hz", 20.0, 20000.0, 7000.0, 1.0, "Where band 3 ends and band 4 begins."),
    Control::log("split4_hz", "Split 4", "Hz", 20.0, 20000.0, 11000.0, 1.0, "Where band 4 ends and band 5 begins."),
    Control::log("split5_hz", "Split 5", "Hz", 20.0, 20000.0, 15000.0, 1.0, "Where band 5 ends and band 6 begins."),
    Control::choice("slope", "Slope", &["12", "24", "48"], 1, "How sharply the bands are divided, in dB per octave.").fixed(),
    Control::choice("phase", "Phase", &["minimum", "linear"], 0, "Minimum adds no delay; linear keeps the timing of all ranges and delays the song to match.").structural(),
    Control::switch("long_lookahead", "Long lookahead", false, "Reserves 20 ms instead of 2 ms; the song is delayed to match.").structural(),
    Control::linear("lookahead_ms", "Lookahead", "ms", 0.0, 20.0, 0.0, 0.1, "The gain moves this long before the sound. Above 2 ms needs Long lookahead."),
    Control::linear("link_pct", "Band link", "%", 0.0, 100.0, 0.0, 1.0, "How far the bands move together."),
    Control::switch("auto_split", "Automatic splits", false, "Places the splits in the quiet places between busy ranges of the whole song. They stay put while it plays.").fixed(),
    Control::choice("split_from", "Splits from", &["input", "key"], 0, "What automatic splits listen to. Tools in one linked group that listen to the key get the same splits.").fixed(),
];

const BAND: &[Control] = unit_controls![
    Control::choice("level", "Band auto level", &["auto", "on", "off"], 0, "Keeps the band as loud as before. Auto: on, unless the band listens to another track.").fixed(),
    Control::linear("mix", "Band mix", "%", 0.0, 100.0, 100.0, 1.0, "Blend between the untouched and the compressed band."),
    Control::switch("bypass", "Band bypass", false, "Passes this band through untouched."),
    Control::switch("solo", "Solo", false, "Plays only the soloed bands."),
    Control::choice("scope", "Band channels", &["stereo", "mid", "side", "left", "right"], 0, "Which part of the stereo sound this band changes.").fixed(),
    Control::choice("key_range", "Key range", &["band", "full"], 0, "Whether the band hears its own range of the key or all of it.").fixed(),
    Control::switch("listen_key", "Hear key", false, "Plays what this band's detector hears instead of the sound.").fixed(),
];

const METERS: &[&str] = &[
    "reduction_db_1", "reduction_db_2", "reduction_db_3", "reduction_db_4", "reduction_db_5", "reduction_db_6",
    "auto_db_1", "auto_db_2", "auto_db_3", "auto_db_4", "auto_db_5", "auto_db_6",
    "split1_hz", "split2_hz", "split3_hz", "split4_hz", "split5_hz",
];

#[derive(Clone, Copy, Default)]
struct Band {
    makeup: f64,
    makeup_was: f64,
    mix: f64,
    mix_was: f64,
    bypass: bool,
    solo: bool,
    scope: usize,
    full_key: bool,
    level: usize,
    follow: bool,
    hear: bool,
}

/// The pieces of sound worked on, kept so that none is cleared or copied for
/// every 16 samples.
struct Work {
    main: [[f32; CHUNK]; 2],
    own: [[[f32; CHUNK]; 2]; BANDS],
    x: [[f64; CHUNK]; 2],
    wide: [[f64; CHUNK]; 2],
    sound: Bands,
    main_split: Bands,
    own_split: Bands,
    main_full: [[f64; CHUNK]; 2],
    det: [[f64; CHUNK]; 2],
    gr: [[[f64; CHUNK]; 2]; BANDS],
    dry: [[f64; CHUNK]; 2],
    chosen: [[f64; CHUNK]; 2],
    wet: [[f64; CHUNK]; 2],
    mixed: [[f64; CHUNK]; 2],
    listened: [[f64; CHUNK]; 2],
    /// The bands added up without their corrections, and what each turns.
    raw: [[f64; CHUNK]; 2],
    turned: [[[f64; CHUNK]; 2]; BANDS],
}

impl Work {
    fn new() -> Box<Work> {
        let pair = [[0.0; CHUNK]; 2];
        let bands = [pair; BANDS];
        Box::new(Work { main: [[0.0; CHUNK]; 2], own: [[[0.0; CHUNK]; 2]; BANDS], x: pair, wide: pair, sound: bands, main_split: bands, own_split: bands, main_full: pair, det: pair, gr: bands, dry: pair, chosen: pair, wet: pair, mixed: pair, listened: pair, raw: pair, turned: bands })
    }
}

struct Multiband {
    /// Version 2: what is worked out once for a piece is worked out on the
    /// song's grid only, so the host's blocks change nothing.
    gridded: bool,
    /// Made with a minimum phase split: see `Tool::unchanged`.
    turns: Option<Box<[Signal; TURNS]>>,
    work: Box<Work>,
    design: Design,
    audio: Signal,
    key: Signal,
    keys: Vec<Signal>,
    /// Keys delayed like the split, for bands that hear all of them.
    full: Vec<[Line; 2]>,
    units: Vec<Unit>,
    lines: Vec<PairLine>,
    /// What each detector heard, in time with the sound.
    heard: Vec<[Line; 2]>,
    bands: [Band; BANDS],
    count: usize,
    link: f64,
    reserve: usize,
    probes: Probes,
    auto_split: bool,
    from_key: bool,
    /// The split controls, and what automatic placing found.
    manual: [f64; SPLITS],
    placed: Option<[f64; SPLITS]>,
    used: [f64; SPLITS],
    order: usize,
    /// Stored values were not being replayed; place again when they are.
    stale: bool,
    /// Placed while the song was heard a second time, so before its values
    /// were final.
    early: bool,
    /// Samples in a row without sound or key.
    silent: usize,
    /// Found at rest and heard only silence since. Looking through every filter
    /// costs more than the silence itself, so it is done once.
    rested: bool,
}

impl Tool for Multiband {
    fn latency(&self) -> usize {
        self.design.latency() + self.reserve
    }

    fn splits(&self) -> bool {
        true
    }

    fn reset(&mut self) {
        self.rested = false;
        self.audio.clear();
        self.key.clear();
        self.keys.iter_mut().for_each(Signal::clear);
        self.turns.iter_mut().for_each(|t| t.iter_mut().for_each(Signal::clear));
        self.full.iter_mut().chain(self.heard.iter_mut()).flatten().for_each(Line::clear);
        self.lines.iter_mut().for_each(PairLine::clear);
        self.units.iter_mut().for_each(Unit::clear);
        // The placed splits stay: they belong to the song, not to the sound.
        self.probes.clear();
        self.silent = 0;
    }

    fn update(&mut self, p: &Params) {
        self.rested = false;
        let count = p.count(0).min(BANDS);
        if count != self.count {
            self.placed = None;
        }
        self.count = count;
        self.manual = core::array::from_fn(|i| p.get(i));
        self.order = [2, 4, 8][p.get(SLOPE) as usize];
        self.auto_split = p.get(AUTO_SPLIT) >= 0.5;
        self.from_key = p.get(SPLIT_FROM) >= 0.5;
        self.apply_splits();
        self.link = p.get(LINK) * 0.01;
        for i in 0..self.count {
            let v = |c: usize| p.item(0, i, c);
            self.units[i].set(settings(v, p.get(LOOK)));
            self.units[i].listens = v(HEAR) >= 0.5;
            self.bands[i] = Band {
                makeup: v(MAKEUP),
                makeup_was: p.item_was(0, i, MAKEUP),
                mix: v(MIX) * 0.01,
                mix_was: p.item_was(0, i, MIX) * 0.01,
                bypass: v(BYPASS) >= 0.5,
                solo: v(SOLO) >= 0.5,
                scope: v(SCOPE) as usize,
                full_key: v(KEY_RANGE) >= 0.5,
                level: v(LEVEL) as usize,
                follow: v(FOLLOW) >= 0.5,
                hear: v(HEAR) >= 0.5,
            };
        }
    }

    fn measures_twice(&self, _params: &Params) -> bool {
        self.auto_split || self.bands[..self.count].iter().any(|b| b.follow)
    }

    fn unchanged(&mut self, slot: usize, piece: &mut [[f32; CHUNK]; 2], n: usize) -> bool {
        match &mut self.turns {
            Some(turns) => turns[slot].turn(&mut self.design, piece, n),
            None => false,
        }
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let count = self.count;
        let w = &mut *self.work;
        let has_main = match io.key() {
            Some((l, r)) => {
                w.main[0][..n].copy_from_slice(l);
                w.main[1][..n].copy_from_slice(r);
                true
            }
            None => false,
        };
        let mut has_own = [false; BANDS];
        for (i, has) in has_own.iter_mut().enumerate().take(count) {
            if let Some((l, r)) = io.item_key(0, i) {
                w.own[i][0][..n].copy_from_slice(l);
                w.own[i][1][..n].copy_from_slice(r);
                *has = true;
            }
        }
        if self.auto_split {
            if !io.auto.replay {
                self.stale = true;
            } else if self.stale || self.placed.is_none() || (self.early && !io.auto.recording()) {
                self.placed = splits::place(io.auto, PROBE_LANE, count.saturating_sub(1));
                self.stale = false;
                self.early = io.auto.recording();
                self.apply_splits();
            }
        }
        let w = &mut *self.work;
        let zero = |v: &[f32]| v[..n].iter().all(|&v| v == 0.0);
        let nothing = zero(io.left)
            && zero(io.right)
            && (!has_main || zero(&w.main[0]) && zero(&w.main[1]))
            && (0..count).all(|i| !has_own[i] || zero(&w.own[i][0]) && zero(&w.own[i][1]));
        self.silent = if nothing { self.silent.saturating_add(n) } else { 0 };
        self.rested &= nothing;
        // Nothing in and nothing left over: the output is the silent input. The
        // measuring pass works on, because it records what it hears.
        if !io.auto.recording() && (self.rested || self.at_rest()) {
            self.rested = true;
            self.audio.idle(n);
            self.key.idle(n);
            self.keys.iter_mut().for_each(|k| k.idle(n));
            for unit in &mut self.units[..count] {
                unit.run(&[[0.0; CHUNK]; 2], n, 0.0, &mut self.work.gr[0]);
            }
            io.meters[..BANDS].fill(0.0);
            return;
        }
        let w = &mut *self.work;
        let any_solo = self.bands[..count].iter().any(|b| b.solo);
        let any_hear = self.bands[..count].iter().any(|b| b.hear);
        let mut shift = [0.0; BANDS];
        if count > 0 {
            let off_grid = self.gridded && io.frame.rem_euclid(CHUNK as i64) != 0;
            let deep = io.auto.is_deep();
            let follow = follow_shift(if self.gridded { io.auto.grid_input_lufs(0) } else { io.auto.input_lufs(0, 0) }, deep);
            for i in 0..count {
                if self.bands[i].follow && !has_main && !has_own[i] {
                    shift[i] = follow;
                }
                self.units[i].prepare(off_grid);
            }
        }
        // Stored and running corrections move evenly inside a piece, so its two
        // ends are enough.
        let mut level = [None; BANDS];
        for b in 0..count {
            let keyed = has_main || has_own[b];
            if self.bands[b].level == 1 || (self.bands[b].level == 0 && !keyed) {
                level[b] = Some((io.auto.corr_db(b + 1, 0), io.auto.corr_db(b + 1, n - 1)));
            }
        }
        // First the split, for the whole piece.
        let latency = self.design.latency();
        for i in 0..n {
            w.x[0][i] = io.left[i] as f64;
            w.x[1][i] = io.right[i] as f64;
        }
        if self.auto_split && io.auto.recording() {
            for i in 0..n {
                let mono = if has_main && self.from_key { (w.main[0][i] + w.main[1][i]) as f64 * 0.5 } else { (w.x[0][i] + w.x[1][i]) * 0.5 };
                self.probes.push(mono, io.auto, PROBE_LANE, i, io.frame);
            }
        }
        self.audio.run(&mut self.design, &w.x, n, &mut w.sound);
        if has_main {
            for c in 0..2 {
                for i in 0..n {
                    w.wide[c][i] = w.main[c][i] as f64;
                }
            }
            self.key.run(&mut self.design, &w.wide, n, &mut w.main_split);
            for c in 0..2 {
                for i in 0..n {
                    w.main_full[c][i] = self.full[BANDS][c].tick(w.wide[c][i], latency);
                }
            }
        }
        // Then each compressor, on what its detector is given.
        for b in 0..count {
            let band = &self.bands[b];
            let input = if has_own[b] {
                for c in 0..2 {
                    for i in 0..n {
                        w.wide[c][i] = w.own[b][c][i] as f64;
                    }
                }
                self.keys[b].run(&mut self.design, &w.wide, n, &mut w.own_split);
                for c in 0..2 {
                    for i in 0..n {
                        let full = self.full[b][c].tick(w.wide[c][i], latency);
                        w.det[c][i] = if band.full_key { full } else { w.own_split[b][c][i] };
                    }
                }
                &w.det
            } else if has_main {
                if band.full_key { &w.main_full } else { &w.main_split[b] }
            } else if band.scope != 0 {
                for i in 0..n {
                    let part = select([w.sound[b][0][i], w.sound[b][1][i]], band.scope);
                    w.det[0][i] = part[0];
                    w.det[1][i] = part[1];
                }
                &w.det
            } else {
                &w.sound[b]
            };
            self.units[b].run(input, n, shift[b], &mut w.gr[b]);
        }
        if self.link > 0.0 && count > 1 {
            for c in 0..2 {
                for i in 0..n {
                    let deepest = w.gr[..count].iter().fold(f64::MIN, |m, g| m.max(g[c][i]));
                    for g in w.gr[..count].iter_mut() {
                        g[c][i] += self.link * (deepest - g[c][i]);
                    }
                }
            }
        }
        // Then the bands are changed and added, one stage at a time so that
        // several samples are worked side by side.
        let mut sum = [[0.0f64; CHUNK]; 2];
        let mut reduction = [0.0f64; BANDS];
        if any_hear {
            w.listened = [[0.0; CHUNK]; 2];
        }
        if count == 0 {
            self.lines[0].run(&w.sound[0], n, self.reserve, &mut sum);
        }
        let recording = io.auto.recording();
        // For the whole tool's level: the bands as they would add up without
        // their stored corrections. Listening to a key plays none of them.
        let weighing = recording && io.auto.is_deep() && io.auto.keeps_split() && !any_hear && count > 0;
        if weighing {
            w.raw = [[0.0; CHUNK]; 2];
            w.turned = [[[0.0; CHUNK]; 2]; BANDS];
        }
        let along: [f32; CHUNK] = core::array::from_fn(|i| (i + 1) as f32 / n as f32);
        for b in 0..count {
            let band = &self.bands[b];
            self.lines[b].run(&w.sound[b], n, self.reserve, &mut w.dry);
            if any_hear {
                for c in 0..2 {
                    for i in 0..n {
                        let heard = self.heard[b][c].tick(self.units[b].heard[c][i], self.reserve);
                        if band.hear {
                            w.listened[c][i] += heard;
                        }
                    }
                }
            }
            reduction[b] = w.gr[b][0][n - 1].max(w.gr[b][1][n - 1]);
            // The correction in dB at each sample, straight between the ends.
            let (from, to) = level[b].unwrap_or((0.0, 0.0));
            let (start, rise) = if n > 1 { (from as f32, (to - from) as f32 / (n - 1) as f32) } else { (to as f32, 0.0) };
            if band.scope != 0 {
                for i in 0..n {
                    let pair = select([w.dry[0][i], w.dry[1][i]], band.scope);
                    w.chosen[0][i] = pair[0];
                    w.chosen[1][i] = pair[1];
                }
            }
            let part = if band.scope == 0 { &w.dry } else { &w.chosen };
            let (makeup, moves) = (band.makeup_was as f32, (band.makeup - band.makeup_was) as f32);
            // Nothing to record: the correction goes into the same gain.
            let folded = if recording { 0.0 } else { 1.0 };
            // Compared as bits, all at once: no branch for every sample.
            let same = w.gr[b][0].iter().zip(&w.gr[b][1]).fold(0, |m, (l, r)| m | (l.to_bits() ^ r.to_bits())) == 0;
            let mut gain = [0.0f32; CHUNK];
            for c in 0..2 {
                if c == 0 || !same {
                    for (i, g) in gain.iter_mut().enumerate() {
                        *g = gain32(makeup + moves * along[i] - w.gr[b][c][i] as f32 + folded * (start + rise * i as f32));
                    }
                }
                for i in 0..CHUNK {
                    w.wet[c][i] = part[c][i] * gain[i] as f64;
                }
            }
            if recording && level[b].is_some() {
                for i in 0..n {
                    io.auto.record(b + 1, i, (part[0][i] as f32, part[1][i] as f32), (w.wet[0][i] as f32, w.wet[1][i] as f32));
                }
            }
            if weighing && (!any_solo || band.solo) {
                for i in 0..n {
                    let mix = if band.bypass { 0.0 } else { band.mix_was + (band.mix - band.mix_was) * ((i + 1) as f64 / n as f64) };
                    let pair = [w.dry[0][i], w.dry[1][i]];
                    let was = [part[0][i], part[1][i]];
                    let wet = [w.wet[0][i], w.wet[1][i]];
                    let sent = combine(pair, was, [was[0] + mix * (wet[0] - was[0]), was[1] + mix * (wet[1] - was[1])], band.scope);
                    w.raw[0][i] += sent[0];
                    w.raw[1][i] += sent[1];
                    if level[b].is_some() {
                        let turned = combine([0.0; 2], [0.0; 2], [mix * wet[0], mix * wet[1]], band.scope);
                        w.turned[b][0][i] = turned[0];
                        w.turned[b][1][i] = turned[1];
                    }
                }
            }
            if recording && level[b].is_some() {
                for i in 0..n {
                    let g = gain32(start + rise * i as f32) as f64;
                    w.wet[0][i] *= g;
                    w.wet[1][i] *= g;
                }
            }
            let plain = !band.bypass && band.scope == 0 && band.mix == 1.0 && band.mix_was == 1.0;
            if !band.bypass && !plain {
                for i in 0..n {
                    let mix = band.mix_was + (band.mix - band.mix_was) * ((i + 1) as f64 / n as f64);
                    let pair = [w.dry[0][i], w.dry[1][i]];
                    let was = [part[0][i], part[1][i]];
                    let new = combine(pair, was, [was[0] + mix * (w.wet[0][i] - was[0]), was[1] + mix * (w.wet[1][i] - was[1])], band.scope);
                    w.mixed[0][i] = new[0];
                    w.mixed[1][i] = new[1];
                }
            }
            let out = if band.bypass {
                &w.dry
            } else if plain {
                &w.wet
            } else {
                &w.mixed
            };
            if !any_solo || band.solo {
                for c in 0..2 {
                    for i in 0..CHUNK {
                        sum[c][i] += out[c][i];
                    }
                }
            }
        }
        let out = if any_hear { &w.listened } else { &sum };
        for i in 0..n {
            io.left[i] = out[0][i] as f32;
            io.right[i] = out[1][i] as f32;
        }
        if weighing {
            io.auto.record_split([&io.left[..n], &io.right[..n]], &w.raw, &w.turned[..count]);
        }
        for b in 0..BANDS {
            io.meters[b] = reduction[b] as f32;
            io.meters[BANDS + b] = level[b].map_or(0.0, |v| v.1 as f32);
        }
        for j in 0..SPLITS {
            io.meters[2 * BANDS + j] = if j + 1 < count { self.used[j] as f32 } else { 0.0 };
        }
    }
}

impl Multiband {
    fn at_rest(&self) -> bool {
        let tail = self.reserve + CHUNK + if self.design.latency() > 0 { crossover::LINEAR_TAIL } else { 0 };
        self.silent > tail
            && !self.design.building()
            && self.units[..self.count].iter().all(Unit::at_rest)
            && self.audio.still()
            && self.key.still()
            && self.keys.iter().all(Signal::still)
    }

    /// Hands the split points in use to the crossover.
    fn apply_splits(&mut self) {
        let want = match self.placed {
            Some(found) if self.auto_split => found,
            _ => self.manual,
        };
        self.design.set(self.count, &want, self.order, self.auto_split);
        self.used = self.design.splits();
    }
}

/// A delay of up to `size - 1` samples for both sides of a band, with one place
/// to read and write for the two.
struct PairLine {
    buf: Vec<[f64; 2]>,
    at: usize,
}

impl PairLine {
    fn new(max_delay: usize) -> PairLine {
        PairLine { buf: vec![[0.0; 2]; (max_delay + 1).next_power_of_two()], at: 0 }
    }
    fn clear(&mut self) {
        self.buf.fill([0.0; 2]);
        self.at = 0;
    }
    fn run(&mut self, x: &[[f64; CHUNK]; 2], n: usize, delay: usize, y: &mut [[f64; CHUNK]; 2]) {
        let mask = self.buf.len() - 1;
        let back = self.buf.len() - delay;
        let buf = &mut self.buf[..];
        let mut at = self.at;
        let [left, right] = y;
        for i in 0..n {
            buf[at & mask] = [x[0][i], x[1][i]];
            [left[i], right[i]] = buf[(at + back) & mask];
            at += 1;
        }
        self.at = at & mask;
    }
}

/// The part of a stereo pair a band works on.
#[inline]
fn select(x: [f64; 2], scope: usize) -> [f64; 2] {
    match scope {
        1 => [(x[0] + x[1]) * 0.5; 2],
        2 => [(x[0] - x[1]) * 0.5; 2],
        3 => [x[0]; 2],
        4 => [x[1]; 2],
        _ => x,
    }
}

/// Puts a changed part back into the pair it came from.
#[inline]
fn combine(x: [f64; 2], part: [f64; 2], new: [f64; 2], scope: usize) -> [f64; 2] {
    let change = [new[0] - part[0], new[1] - part[1]];
    let both = (change[0] + change[1]) * 0.5;
    match scope {
        1 => [x[0] + both, x[1] + both],
        2 => [x[0] + both, x[1] - both],
        3 => [x[0] + both, x[1]],
        4 => [x[0], x[1] + both],
        _ => new,
    }
}

fn make(p: &Params) -> Box<dyn Tool> {
    build(p, false)
}

fn make_gridded(p: &Params) -> Box<dyn Tool> {
    build(p, true)
}

fn build(p: &Params, gridded: bool) -> Box<dyn Tool> {
    let reserve = if p.get(LONG) >= 0.5 { LOOK_LONG } else { LOOK_SHORT };
    let design = Design::new(p.get(PHASE) >= 0.5);
    let pair = |size: usize| [Line::new(size), Line::new(size)];
    let mut audio = Signal::new(&design);
    audio.leads = true;
    let key = Signal::new(&design);
    let keys = (0..BANDS).map(|i| {
        let mut s = Signal::new(&design);
        s.only = Some(i);
        s
    });
    let keys = keys.collect();
    let latency = design.latency();
    let turns = (latency == 0).then(|| Box::new(Signal::turns(&design)));
    let mut t = Multiband {
        gridded,
        turns,
        work: Work::new(),
        audio,
        key,
        keys,
        full: (0..=BANDS).map(|_| pair(latency)).collect(),
        units: (0..BANDS).map(|_| Unit::new(reserve)).collect(),
        lines: (0..BANDS).map(|_| PairLine::new(reserve)).collect(),
        heard: (0..BANDS).map(|_| pair(reserve)).collect(),
        bands: [Band::default(); BANDS],
        count: 0,
        link: 0.0,
        reserve,
        probes: Probes::new(),
        auto_split: false,
        from_key: false,
        manual: [1000.0; SPLITS],
        placed: None,
        used: [0.0; SPLITS],
        order: 4,
        stale: false,
        early: false,
        silent: 0,
        rested: false,
        design,
    };
    t.update(p);
    // The first responses are made here, all at once, not while playing.
    t.design.refresh(1);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:multiband",
    version: 1,
    label: "Multiband Compressor",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[Group { name: "bands", label: "Bands", max: BANDS, controls: BAND, keyed: true }],
    key: true,
    meters: METERS,
    auto: Auto { level: true, default_on: false, lanes: BANDS + PROBES },
    make,
}, Def {
    kind: "paw:multiband",
    version: 2,
    label: "Multiband Compressor",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[Group { name: "bands", label: "Bands", max: BANDS, controls: BAND, keyed: true }],
    key: true,
    meters: METERS,
    auto: Auto { level: true, default_on: false, lanes: BANDS + PROBES },
    make: make_gridded,
}];
