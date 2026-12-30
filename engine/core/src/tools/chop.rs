//! `paw:chop`: chop and repeat, locked to the song position. A pattern of steps
//! decides for each step what it plays: the live sound, a slice from earlier
//! steps, forwards or backwards, repeated, pitched, gated or filtered.
//!
//! Hits are spread evenly over the pattern as in G. Toussaint, "The Euclidean
//! algorithm generates traditional musical rhythms" (BRIDGES, 2005). Pitched
//! slices are read with a windowed-sinc interpolator whose cut-off falls with
//! the pitch (J. O. Smith and P. Gossett, "A flexible sampling-rate conversion
//! method", ICASSP 1984), so raised slices don't fold back. Every chance is
//! drawn from the seed and the step's place in the song.

use super::chorus::motion::{hush, sine, unit};
use super::reverb::space::{Line, OnePole};
use crate::math::{exp2_fast, log2_fast, gain_fast, pow, sin, sqrt, PI};
use crate::tool::{Auto, Control, Def, Group, Io, Params, Status, Tool};
use std::rc::Rc;

const PATTERN: usize = 0;
const AMOUNT: usize = 1;
const STEP: usize = 2;
const LENGTH: usize = 3;
const HITS: usize = 4;
const ROTATE: usize = 5;
const REPEATS: usize = 6;
const PITCH: usize = 7;
const GATE: usize = 8;
const CHANCE: usize = 9;
const SEED: usize = 10;
const HOLD: usize = 11;
const CUTOFF: usize = 12;

const S_STEP: usize = 0;
const S_PLAY: usize = 1;
const S_FROM: usize = 2;
const S_REPEATS: usize = 3;
const S_REVERSE: usize = 4;
const S_PITCH: usize = 5;
const S_GATE: usize = 6;
const S_LEVEL: usize = 7;
const S_CUTOFF: usize = 8;

const PATTERNS: &[&str] = &["stutter", "repeat", "reverse", "gate", "build", "plain"];
const STEPS: &[&str] = &["1/32", "1/16", "1/8t", "1/8", "1/4"];
const STEP_QUARTERS: &[f64] = &[0.125, 0.25, 1.0 / 3.0, 0.5, 1.0];
const MOST_STEPS: usize = 32;

const CONTROLS: &[Control] = &[
    Control::choice("pattern", "Pattern", PATTERNS, 0, "What the steps do when a step has no settings of its own."),
    Control::linear("amount_pct", "Amount", "%", 0.0, 100.0, 100.0, 1.0, "How much of the pattern happens: fewer steps change, gates open and pitches settle towards 0."),
    Control::choice("step", "Step", STEPS, 1, "The length of one step."),
    Control::linear("length", "Length", "steps", 1.0, 32.0, 16.0, 1.0, "Steps in the pattern."),
    Control::linear("hits", "Hits", "steps", 1.0, 32.0, 32.0, 1.0, "How many steps sound, spread evenly over the pattern; the others are silent."),
    Control::linear("rotate", "Rotate", "steps", 0.0, 31.0, 0.0, 1.0, "Moves the spread hits along."),
    Control::linear("repeats", "Repeats", "", 1.0, 8.0, 1.0, 1.0, "Each step plays its slice this many times, times the pattern's own repeats."),
    Control::linear("pitch_st", "Pitch", "st", -24.0, 24.0, 0.0, 1.0, "Added to the pitch of every changed step."),
    Control::linear("gate_pct", "Gate", "%", 5.0, 100.0, 100.0, 1.0, "How long each repeat sounds."),
    Control::linear("chance_pct", "Chance", "%", 0.0, 100.0, 100.0, 1.0, "The share of steps that do their effect, drawn from the seed."),
    Control::linear("seed", "Seed", "", 0.0, 999.0, 1.0, 1.0, "Another seed draws other steps; the same seed always the same.").fixed(),
    Control::switch("hold", "Hold", false, "Keeps playing the last pattern's worth of sound while this is on."),
    Control::log("cutoff_hz", "Filter", "Hz", 100.0, 20000.0, 20000.0, 1.0, "Darkens the changed steps; 20000 is off."),
];

const STEP_CONTROLS: &[Control] = &[
    Control::linear("step", "Step", "", 1.0, 32.0, 1.0, 1.0, "Which step of the pattern these settings are for."),
    Control::switch("play", "Play", true, "Off, the step is silent."),
    Control::linear("from", "From", "steps back", 0.0, 8.0, 0.0, 1.0, "Which earlier step's sound it plays; 0 is the step itself."),
    Control::linear("repeats", "Repeats", "", 1.0, 16.0, 1.0, 1.0, "How many times the slice plays within the step."),
    Control::switch("reverse", "Reverse", false, "Plays the slice backwards."),
    Control::linear("pitch_st", "Pitch", "st", -24.0, 24.0, 0.0, 1.0, "Pitch of this step."),
    Control::linear("gate_pct", "Gate", "%", 5.0, 100.0, 100.0, 1.0, "How long each repeat sounds."),
    Control::linear("level_db", "Level", "dB", -48.0, 6.0, 0.0, 0.1, "Level of this step."),
    Control::log("cutoff_hz", "Filter", "Hz", 100.0, 20000.0, 20000.0, 1.0, "Darkens this step; 20000 is off."),
];

/// What one step does.
#[derive(Clone, Copy, PartialEq, Debug)]
struct Plan {
    play: bool,
    from: usize,
    repeats: usize,
    reverse: bool,
    pitch: f64,
    gate: f64,
    level_db: f64,
    cutoff: f64,
}

const PLAIN: Plan = Plan { play: true, from: 0, repeats: 1, reverse: false, pitch: 0.0, gate: 1.0, level_db: 0.0, cutoff: 20000.0 };

fn pattern_step(pattern: usize, slot: usize) -> Plan {
    let mut s = PLAIN;
    match pattern {
        // A short stutter at the end of each half.
        0 => {
            if slot % 8 == 7 {
                s.repeats = 4;
            } else if slot % 16 == 14 {
                s.repeats = 2;
            }
        }
        // The first two steps of each half come again as its third and fourth.
        1 => {
            if slot % 8 == 2 || slot % 8 == 3 {
                s.from = 2;
            } else if slot % 8 >= 6 {
                s.from = 4;
            }
        }
        // The last beat runs backwards through the beat before it.
        2 => {
            if slot % 16 >= 12 {
                s.reverse = true;
                s.from = 2 * (slot % 4) + 1;
            }
        }
        3 => s.gate = 0.5,
        // Repeats that double towards the end.
        4 => {
            s.repeats = match slot % 16 {
                8..=11 => 2,
                12 | 13 => 4,
                14 | 15 => 8,
                _ => 1,
            };
        }
        _ => {}
    }
    s
}

/// Whether `slot` is one of `hits` evenly spread over `length`.
fn hit(slot: usize, hits: usize, length: usize, rotate: usize) -> bool {
    hits >= length || ((slot + rotate) * hits) % length < hits
}

/// Fades between slices, in samples (2 ms).
const FADE: f64 = 96.0;
/// How long the step filter takes to its new cut, in samples (20 ms).
const GLIDE: u32 = 960;
/// The line's room: 5 s.
const ROOM: usize = 240_000;

/// One slice as it plays: which samples, how fast, and how loud.
#[derive(Clone, Copy, Default)]
struct Slice {
    /// The live sound, sample for sample.
    live: bool,
    silent: bool,
    /// Song position of the source's first sample, and of this slice's start.
    base: i64,
    start: i64,
    length: f64,
    reverse: bool,
    rate: f64,
    /// The repeat this belongs to: its start and open length, for the gate.
    repeat_start: i64,
    open: f64,
    gain: f64,
    cutoff: f64,
}

impl Slice {
    fn through(&self) -> bool {
        self.live && !self.silent && self.gain == 1.0 && self.open == f64::INFINITY
    }
}

/// Taps of the pitched reader and the pitch ratios its tables are cut for.
const TAPS: usize = 32;
const PHASES: usize = 256;
const RATIOS: [f64; 8] = [1.0, 1.26, 1.5, 1.8, 2.2, 2.7, 3.3, 4.0];

thread_local! {
    /// Worked out once: every edit while the song plays builds the tool again.
    static TABLES: Rc<Vec<f32>> = Rc::new(tables());
}

fn tables() -> Vec<f32> {
    let beta = 8.0;
    let i0 = |x: f64| {
        let (mut sum, mut term) = (1.0, 1.0);
        for k in 1..30 {
            let t: f64 = x / (2.0 * k as f64);
            term *= t * t;
            sum += term;
        }
        sum
    };
    let mut out = vec![0.0f32; RATIOS.len() * (PHASES + 1) * TAPS];
    for (r, ratio) in RATIOS.iter().enumerate() {
        // A little below half the rate of what is read out.
        let cut = 0.92 / ratio;
        for p in 0..=PHASES {
            let frac = p as f64 / PHASES as f64;
            let row = &mut out[(r * (PHASES + 1) + p) * TAPS..][..TAPS];
            let mut w = [0.0f64; TAPS];
            for (k, v) in w.iter_mut().enumerate() {
                let x = k as f64 - (TAPS as f64 / 2.0 - 1.0) - frac;
                let q = x / (TAPS as f64 / 2.0);
                let sinc = if x.abs() < 1e-9 { cut } else { sin(PI * cut * x) / (PI * x) };
                *v = sinc * i0(beta * sqrt((1.0 - q * q).max(0.0))) / i0(beta);
            }
            let sum: f64 = w.iter().sum();
            for (o, v) in row.iter_mut().zip(w) {
                *o = (v / sum) as f32;
            }
        }
    }
    out
}

/// What step number `k` of the song does.
fn plan_for(p: &Params, k: i64) -> Plan {
    let length = p.get(LENGTH) as usize;
    let slot = k.rem_euclid(length as i64) as usize;
    let amount = p.get(AMOUNT) * 0.01;
    if unit(p.get(SEED) as u64, k) >= p.get(CHANCE) * 0.01 * amount {
        return PLAIN;
    }
    let mut s = pattern_step(p.get(PATTERN) as usize, slot);
    for item in 0..p.count(0) {
        let v = |c: usize| p.item(0, item, c);
        if v(S_STEP) as usize == slot + 1 {
            s = Plan { play: v(S_PLAY) >= 0.5, from: v(S_FROM) as usize, repeats: v(S_REPEATS) as usize, reverse: v(S_REVERSE) >= 0.5, pitch: v(S_PITCH), gate: v(S_GATE) * 0.01, level_db: v(S_LEVEL), cutoff: v(S_CUTOFF) };
        }
    }
    if !hit(slot, p.get(HITS) as usize, length, p.get(ROTATE) as usize) {
        s.play = false;
    }
    s.repeats = (s.repeats * p.get(REPEATS) as usize).min(32);
    s.pitch = ((s.pitch + p.get(PITCH)) * amount).clamp(-24.0, 24.0);
    s.gate = 1.0 - amount * (1.0 - s.gate * p.get(GATE) * 0.01);
    s.level_db *= amount;
    let cut = s.cutoff.min(p.get(CUTOFF));
    s.cutoff = if cut >= 19999.0 { 20000.0 } else { 20000.0 * pow(cut / 20000.0, amount) };
    s
}

/// The pattern from each step number in `steps` on: whether it plays, how many
/// steps back its sound comes from, its repeats, whether it runs backwards, its
/// pitch in semitones, its gate (0 to 1), level in dB and filter in Hz.
pub fn picture(p: &Params, steps: &[f64]) -> (usize, Vec<f64>) {
    let flag = |v: bool| if v { 1.0 } else { 0.0 };
    let out = steps.iter().flat_map(|&k| {
        let s = plan_for(p, k as i64);
        // As `slice` plays it: what has not been heard yet is taken from a step back.
        let from = if s.reverse || s.pitch > 0.0 { s.from.max(1) } else { s.from };
        [flag(s.play), from as f64, s.repeats as f64, flag(s.reverse), s.pitch, s.gate, s.level_db, s.cutoff]
    });
    (8, out.collect())
}

struct Chop {
    /// Two lines: the one being written, and the one held while Hold is on.
    lines: [[Line; 2]; 2],
    writing: usize,
    /// Song position of the first sample in each line, and one past the last.
    since: [i64; 2],
    until: [i64; 2],
    held: Option<i64>,
    table: Rc<Vec<f32>>,
    now: Slice,
    before: Slice,
    faded: f64,
    fade_over: f64,
    /// Which step, repeat and loop `now` belongs to.
    id: (i64, usize, usize),
    plan: Plan,
    /// Coefficient of the step filter, moving towards the slice's in even
    /// steps of pitch.
    coef: f64,
    goal: f64,
    ratio: f64,
    left: u32,
    low: [[OnePole; 2]; 2],
    /// The pattern's length in samples, what Hold keeps.
    span: f64,
    quiet: u32,
}

impl Chop {
    fn read(&self, c: usize, source: usize, q: f64, rate: f64) -> f64 {
        let back = (self.until[source] - 1) as f64 - q;
        if back < 0.0 || q < self.since[source] as f64 {
            return 0.0;
        }
        let line = &self.lines[source][c];
        let whole = back as usize;
        if back == whole as f64 {
            return line.get(whole.min(line.capacity()));
        }
        let r = RATIOS.iter().position(|&r| rate <= r).unwrap_or(RATIOS.len() - 1);
        let frac = back - whole as f64;
        let at = frac * PHASES as f64;
        let p = (at as usize).min(PHASES - 1);
        let t = at - p as f64;
        let rows = &self.table[(r * (PHASES + 1) + p) * TAPS..][..2 * TAPS];
        let first = whole as i64 - (TAPS as i64 / 2 - 1);
        let mut sum = 0.0;
        for k in 0..TAPS {
            let n = (first + k as i64).clamp(0, line.capacity() as i64) as usize;
            let w = rows[k] as f64 + t * (rows[TAPS + k] - rows[k]) as f64;
            sum += w * line.get(n);
        }
        sum
    }

    /// The sound of a slice at song position `at`.
    fn value(&self, s: &Slice, at: i64, x: [f64; 2]) -> [f64; 2] {
        // Before anything has played there is no slice yet: it has no level, and no length to gate by.
        if s.silent || s.gain == 0.0 {
            return [0.0; 2];
        }
        let mut gain = s.gain;
        if s.open != f64::INFINITY {
            let w = (at - s.repeat_start) as f64;
            gain *= ((s.open - w) / FADE.min(s.open * 0.5)).clamp(0.0, 1.0);
            if gain == 0.0 {
                return [0.0; 2];
            }
        }
        if s.live && self.held.is_none() {
            return if gain == 1.0 { x } else { [x[0] * gain, x[1] * gain] };
        }
        let u = (at - s.start) as f64 * s.rate;
        let mut q = if s.live {
            at as f64
        } else if s.reverse {
            s.base as f64 + (s.length - 1.0 - u)
        } else {
            s.base as f64 + u
        };
        let mut source = self.writing;
        if let Some(hold) = self.held {
            // Held: the last pattern's worth, round and round.
            source = 1 - self.writing;
            let span = self.span.max(1.0);
            let from = hold as f64 - span;
            q = from + (q - from).rem_euclid(span);
        }
        [gain * self.read(0, source, q, s.rate), gain * self.read(1, source, q, s.rate)]
    }

    /// The slice playing at song position `at`, with its identity.
    fn slice(&mut self, p: &Params, at: i64, step: f64) -> ((i64, usize, usize), Slice) {
        let k = (at as f64 / step).floor() as i64;
        let start_of = |k: i64| (k as f64 * step).ceil() as i64;
        let start = start_of(k);
        if self.id.0 != k {
            self.plan = plan_for(p, k);
        }
        let s = self.plan;
        let length = (start_of(k + 1) - start) as f64 / s.repeats as f64;
        let t = (at - start) as f64;
        let r = ((t / length) as usize).min(s.repeats - 1);
        let repeat_start = start + (r as f64 * length).ceil() as i64;
        let rate = if s.pitch == 0.0 { 1.0 } else { exp2_fast(s.pitch / 12.0) };
        // A raised slice runs out before the repeat ends and starts again.
        let loops = if rate > 1.0 { (((at - repeat_start) as f64 * rate) / length) as usize } else { 0 };
        let loop_start = repeat_start + (loops as f64 * length / rate).ceil() as i64;
        // Sound not yet heard can't be played: reversed or raised slices reach back.
        let from = if s.reverse || rate > 1.0 { s.from.max(1) } else { s.from };
        let live = from == 0 && r == 0 && loops == 0 && rate == 1.0 && !s.reverse;
        let base = start_of(k - from as i64);
        let slice = Slice {
            live,
            silent: !s.play,
            base,
            start: loop_start,
            length: length.floor().max(1.0),
            reverse: s.reverse,
            rate,
            repeat_start,
            open: if s.gate >= 0.999 { f64::INFINITY } else { s.gate * length },
            gain: if s.level_db == 0.0 { 1.0 } else { gain_fast(s.level_db) },
            cutoff: s.cutoff,
        };
        ((k, r, loops), slice)
    }
}

impl Tool for Chop {
    fn reset(&mut self) {
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover) {
            return;
        }
        for line in self.lines.iter_mut().flatten() {
            line.reset();
        }
        self.since = [i64::MAX; 2];
        self.until = [0; 2];
        self.writing = 0;
        self.held = None;
        self.now = Slice::default();
        self.before = Slice::default();
        self.faded = 1.0;
        self.id = (i64::MIN, 0, 0);
        self.coef = 1.0;
        self.goal = 1.0;
        self.left = 0;
        for l in self.low.iter_mut().flatten() {
            l.reset();
        }
        self.quiet = 0;
    }
    fn settled(&self) -> bool {
        self.held.is_none() && self.quiet as usize > ROOM
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let p = io.params;
        let step = io.quarter * STEP_QUARTERS[p.get(STEP) as usize];
        let room = self.lines[0][0].capacity();
        self.span = (p.get(LENGTH) * step).min((room - 2 * TAPS) as f64).floor();
        let hold = p.get(HOLD) >= 0.5;
        for i in 0..n {
            let at = io.frame + i as i64;
            let x = [io.left[i] as f64, io.right[i] as f64];
            self.quiet = if x == [0.0; 2] { self.quiet.saturating_add(1) } else { 0 };
            if hold != self.held.is_some() {
                if hold {
                    self.held = Some(at);
                    self.writing = 1 - self.writing;
                    self.since[self.writing] = i64::MAX;
                } else {
                    self.held = None;
                }
                // Fade into or out of the held sound, unless nothing has
                // played yet and there is nothing to fade from.
                if self.id.0 != i64::MIN {
                    self.before = self.now;
                    self.faded = 0.0;
                    self.fade_over = FADE;
                }
            }
            let w = self.writing;
            // After a jump the line only holds what was written since.
            #[allow(unused_mut)]
            let mut gap = self.until[w] != at;
            #[cfg(test)]
            {
                gap &= !super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover);
            }
            if self.since[w] == i64::MAX || gap {
                self.since[w] = at;
            }
            for c in 0..2 {
                self.lines[w][c].push(x[c]);
            }
            self.until[w] = at + 1;
            let (id, slice) = self.slice(p, at, step);
            if id != self.id {
                let same = slice.through() && self.now.through();
                if self.id.0 != i64::MIN && !same {
                    self.before = self.now;
                    self.faded = 0.0;
                    self.fade_over = FADE.min(slice.length * 0.5).max(1.0);
                }
                self.id = id;
            }
            self.now = slice;
            let mut y = self.value(&slice, at, x);
            if self.faded < 1.0 {
                self.faded = (self.faded + 1.0 / self.fade_over).min(1.0);
                let share = 0.5 + 0.5 * sine(self.faded * 0.5 - 0.25);
                let old = self.value(&self.before, at, x);
                y = [old[0] + share * (y[0] - old[0]), old[1] + share * (y[1] - old[1])];
            }
            let target = if slice.cutoff >= 19999.0 { 1.0 } else { OnePole::coef(slice.cutoff) };
            if target != self.goal {
                self.goal = target;
                self.left = GLIDE;
                self.ratio = exp2_fast(log2_fast(target / self.coef) / GLIDE as f64);
            }
            if self.left > 0 {
                self.left -= 1;
                self.coef = if self.left == 0 { self.goal } else { (self.coef * self.ratio).min(1.0) };
            }
            for c in 0..2 {
                if self.coef < 1.0 {
                    let first = self.low[0][c].low(y[c], self.coef);
                    y[c] = hush(self.low[1][c].low(first, self.coef));
                } else {
                    // Follows along, so the filter comes in without a step.
                    self.low[0][c].low(y[c], 1.0);
                    self.low[1][c].low(y[c], 1.0);
                }
            }
            io.left[i] = y[0] as f32;
            io.right[i] = y[1] as f32;
        }
        let length = p.get(LENGTH) as i64;
        io.meters[0] = (self.id.0.rem_euclid(length.max(1)) + 1) as f32;
        #[cfg(test)]
        super::reverb::space::planted::spoil(io);
    }
}

fn make(_params: &Params) -> Box<dyn Tool> {
    let lines = || [Line::new(ROOM), Line::new(ROOM)];
    let mut chop = Chop {
        lines: [lines(), lines()],
        writing: 0,
        since: [i64::MAX; 2],
        until: [0; 2],
        held: None,
        table: TABLES.with(Rc::clone),
        now: Slice::default(),
        before: Slice::default(),
        faded: 1.0,
        fade_over: FADE,
        id: (i64::MIN, 0, 0),
        plan: PLAIN,
        coef: 1.0,
        goal: 1.0,
        ratio: 1.0,
        left: 0,
        low: Default::default(),
        span: 1.0,
        quiet: 0,
    };
    chop.reset();
    Box::new(chop)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:chop",
    version: 1,
    label: "Chop and repeat",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[Group { name: "steps", label: "Steps", max: MOST_STEPS, controls: STEP_CONTROLS, keyed: false }],
    key: false,
    meters: &["step"],
    auto: Auto::LEVEL,
    make,
}];

#[cfg(test)]
mod tests {
    use super::super::chorus::motion::rules::{self, Rules};
    use super::*;
    use crate::testkit::*;

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        for pattern in PATTERNS {
            let base = format!(r#"{{"pattern":"{pattern}"}}"#);
            let busy = r#"{"pattern":"stutter","step":"1/32","repeats":2,"pitch_st":5,"gate_pct":60,"cutoff_hz":1200,"hits":11,"steps":[{"id":"a","step":2,"reverse":true,"from":1}]}"#;
            let neutral = format!(r#"{{"pattern":"{pattern}","amount_pct":0}}"#);
            rules::every(Rules {
                def: &DEFS[0],
                neutral: Some(&neutral),
                busy,
                short: &base,
                tail: 24_000,
                sweeps: &[("amount_pct", 0.0, 100.0, &base), ("gate_pct", 5.0, 100.0, &base), ("hits", 1.0, 32.0, &base), ("repeats", 1.0, 8.0, &base), ("pitch_st", -12.0, 12.0, &base), ("chance_pct", 0.0, 100.0, &base), ("cutoff_hz", 200.0, 20000.0, &base), ("hold", 0.0, 1.0, &base)],
                slow_sweeps: &[],
                stepped: (AMOUNT, "amount_pct", 0.0, 100.0, r#"{"pattern":"plain"}"#),
            });
        }
        rules::pieces(&DEFS[0], &[("pattern", 4.0), ("step", 0.0), ("pitch_st", 7.0), ("gate_pct", 40.0), ("cutoff_hz", 900.0), ("hits", 13.0)]);
    }

    #[test]
    fn hits_are_spread_evenly() {
        let spread = |hits: usize| (0..16).filter(|&s| hit(s, hits, 16, 0)).collect::<Vec<_>>();
        assert_eq!(spread(4), vec![0, 4, 8, 12]);
        assert_eq!(spread(5).len(), 5);
        let gaps: Vec<usize> = spread(5).windows(2).map(|w| w[1] - w[0]).collect();
        assert!(gaps.iter().all(|&g| g == 3 || g == 4), "{gaps:?}");
        // The first five steps are not evenly spread.
        assert_ne!(spread(5), vec![0, 1, 2, 3, 4]);
    }

    #[test]
    fn plain_steps_pass_every_sample() {
        let x = noise(24_000, 5, -6.0);
        let run = render(&one_tool("paw:chop", r#"{"pattern":"plain"}"#, "", false), &[("T", &x)], 24_000, Options::default()).unwrap();
        assert_eq!(max_difference(run.post("T"), &x).0, 0.0);
        let chopped = render(&one_tool("paw:chop", r#"{"pattern":"gate"}"#, r#""auto_level":false"#, false), &[("T", &x)], 24_000, Options::default()).unwrap();
        assert!(max_difference(chopped.post("T"), &x).0 > 0.1);
    }

    #[test]
    fn repeats_stay_on_the_grid_and_random_glitches_do_not() {
        // The input repeats every 1/256 bar, so a slice taken a whole number of
        // those back sounds as the input does, and any other does not.
        const P: usize = 375;
        let once = noise(P, 8, -8.0);
        let x = stereo(192_000, |i| (once[0][i % P], once[1][i % P]));
        let off = |y: &[f32]| (48_000..192_000).filter(|&i| (y[i] - x[0][i]).abs() > 0.01).count() as f64 / 144_000.0;
        for pattern in ["stutter", "repeat", "build"] {
            let song = one_tool("paw:chop", &format!(r#"{{"pattern":"{pattern}"}}"#), r#""auto_level":false"#, false);
            let y = render(&song, &[("T", &x)], 192_000, Options::default()).unwrap();
            println!("{pattern}: {:.2} % of samples off the grid", 100.0 * off(&y.post("T")[0]));
            assert!(off(&y.post("T")[0]) < 0.02, "{pattern}");
        }
        // Slices cut at any place.
        let glitch: Vec<f32> = (0..192_000).map(|i| if (i / 6000) % 2 == 1 { x[0][i - 1000 - 137 * (i / 6000) % 977] } else { x[0][i] }).collect();
        println!("random glitches: {:.1} % off", 100.0 * off(&glitch));
        assert!(off(&glitch) > 0.2);
    }
}
