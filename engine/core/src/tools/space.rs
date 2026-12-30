//! What reverb and delay share: note values, a fractional delay line, simple
//! filters, and keeping out of the way of the dry sound or a key.
//!
//! Fractional reads use a Kaiser-windowed sinc (Laakso, Välimäki, Karjalainen
//! and Laine, "Splitting the unit delay", 1996). The bell and band-pass filters
//! are the trapezoidal state-variable filter (Zavalishin, "The Art of VA Filter
//! Design"). Ducking per range lowers only where the lead sounds, after the
//! masking idea in Perez Gonzalez and Reiss, "Improved control for selective
//! minimization of masking using inter-channel dependent effects" (DAFx 2008).

use super::super::drive::over::{interpolate, Lane, F2};
use crate::math::{db_fast, exp, flush, gain_fast, log10, pow, sin, sqrt, tan, time_coef, PI};
use crate::tool::{Params, CHUNK, RATE};

/// Note values as names and quarter notes, shortest first.
pub const NOTE_NAMES: &[&str] = &["1/64", "1/32t", "1/64d", "1/32", "1/16t", "1/32d", "1/16", "1/8t", "1/16d", "1/8", "1/4t", "1/8d", "1/4", "1/2t", "1/4d", "1/2", "1/1t", "1/2d", "1/1"];
pub const NOTE_QUARTERS: &[f64] = &[0.0625, 1.0 / 12.0, 0.09375, 0.125, 1.0 / 6.0, 0.1875, 0.25, 1.0 / 3.0, 0.375, 0.5, 2.0 / 3.0, 0.75, 1.0, 4.0 / 3.0, 1.5, 2.0, 8.0 / 3.0, 3.0, 4.0];
pub const QUARTER_NOTE: usize = 12;

const TAPS: usize = 16;
const PHASES: usize = 256;

/// Interpolation table: `PHASES + 1` rows of `TAPS` weights.
pub fn sinc_table() -> Vec<f32> {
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
    let mut table = vec![0.0f32; (PHASES + 1) * TAPS];
    for p in 0..=PHASES {
        let frac = p as f64 / PHASES as f64;
        let row = &mut table[p * TAPS..(p + 1) * TAPS];
        let mut w = [0.0f64; TAPS];
        for (k, v) in w.iter_mut().enumerate() {
            // Distance from the wanted point, in samples.
            let x = k as f64 - (TAPS as f64 / 2.0 - 1.0) - frac;
            let r = x / (TAPS as f64 / 2.0);
            let sinc = if x.abs() < 1e-9 { 1.0 } else { sin(PI * x) / (PI * x) };
            *v = sinc * i0(beta * sqrt((1.0 - r * r).max(0.0))) / i0(beta);
        }
        let sum: f64 = w.iter().sum();
        for (o, v) in row.iter_mut().zip(w) {
            *o = (v / sum) as f32;
        }
        if p == 0 || p == PHASES {
            // Whole samples are copied exactly.
            row.fill(0.0);
            row[TAPS / 2 - 1 + p / PHASES] = 1.0;
        }
    }
    table
}

/// A ring of past samples, sized to a power of two.
#[derive(Clone)]
pub struct Line {
    buf: Vec<f32>,
    mask: usize,
    at: usize,
}

impl Line {
    pub fn new(longest: usize) -> Line {
        let size = (longest + TAPS + 2).next_power_of_two();
        Line { buf: vec![0.0; size], mask: size - 1, at: 0 }
    }
    pub fn capacity(&self) -> usize {
        self.mask + 1 - TAPS - 2
    }
    pub fn reset(&mut self) {
        self.buf.fill(0.0);
        self.at = 0;
    }
    #[inline(always)]
    pub fn push(&mut self, x: f64) {
        self.at = (self.at + 1) & self.mask;
        self.buf[self.at] = if x.abs() < 1e-18 { 0.0 } else { x as f32 };
    }
    /// The sample pushed `back` pushes ago; 0 is the newest.
    #[inline(always)]
    pub fn get(&self, back: usize) -> f64 {
        self.buf[(self.at + self.mask + 1 - back) & self.mask] as f64
    }
    /// What `get(back)` gave after each of the last `n` pushes, oldest first,
    /// when those samples lie in one piece.
    #[inline(always)]
    pub fn run(&self, back: usize, n: usize) -> Option<&[f32]> {
        let start = (self.at + 2 * (self.mask + 1) - back - (n - 1)) & self.mask;
        self.buf.get(start..start + n)
    }
    /// A read `back` samples ago, fractions included. Fractions need
    /// `back >= TAPS / 2`; shorter reads are rounded.
    #[inline]
    pub fn read(&self, back: f64, table: &[f32]) -> f64 {
        let whole = back as usize;
        let frac = back - whole as f64;
        if frac < 1e-9 || whole < TAPS / 2 {
            return self.get((back + 0.5) as usize);
        }
        // Older samples have higher `back`; the table runs from newer to older.
        let pos = frac * PHASES as f64;
        let p = (pos as usize).min(PHASES - 1);
        let t = pos - p as f64;
        let rows = table[p * TAPS..(p + 2) * TAPS].try_into().expect("two rows");
        // The sixteen samples from `first` back, oldest first in memory.
        let first = whole - (TAPS / 2 - 1);
        let oldest = (self.at + self.mask + 1 - (first + TAPS - 1)) & self.mask;
        match self.buf.get(oldest..oldest + TAPS).and_then(|s| s.try_into().ok()) {
            Some(samples) => interpolate(rows, t, samples),
            // The stretch wraps round the ring.
            None => interpolate(rows, t, &core::array::from_fn(|i| self.get(first + TAPS - 1 - i) as f32)),
        }
    }
}

/// A read head that moves to a new time by cross-fading, never by sliding.
#[derive(Clone, Copy, Default)]
pub struct Head {
    now: f64,
    from: f64,
    left: u32,
    set: bool,
}

const MOVE: u32 = 1440;

impl Head {
    pub fn reset(&mut self) {
        self.set = false;
        self.left = 0;
    }
    /// Asks for a new delay; taken up when no move is running.
    pub fn aim(&mut self, back: f64) {
        if !self.set {
            self.set = true;
            self.now = back;
            self.from = back;
        } else if self.left == 0 && (back - self.now).abs() > 1e-6 {
            self.from = self.now;
            self.now = back;
            self.left = MOVE;
        }
    }
    pub fn target(&self) -> f64 {
        self.now
    }
    /// The delay in whole samples, when the head rests on one.
    pub fn resting(&self) -> Option<usize> {
        (self.left == 0 && self.now == (self.now as usize) as f64).then_some(self.now as usize)
    }
    /// Reads `line` at this head, `offset` samples further back.
    #[inline]
    pub fn read(&self, line: &Line, offset: f64, table: &[f32]) -> f64 {
        let cap = line.capacity() as f64;
        let y = line.read((self.now + offset).clamp(0.0, cap), table);
        if self.left == 0 {
            return y;
        }
        let w = self.left as f64 / MOVE as f64;
        y + w * (line.read((self.from + offset).clamp(0.0, cap), table) - y)
    }
    /// Moves a running cross-fade on by one sample, after all reads of it.
    #[inline]
    pub fn step(&mut self) {
        self.left = self.left.saturating_sub(1);
    }
}

/// One-pole low pass; with `a == 1` it passes everything.
#[derive(Clone, Copy, Default)]
pub struct OnePole {
    s: f64,
}

impl OnePole {
    pub fn coef(hz: f64) -> f64 {
        1.0 - exp(-2.0 * PI * hz.min(RATE * 0.45) / RATE)
    }
    #[inline(always)]
    pub fn low(&mut self, x: f64, a: f64) -> f64 {
        self.s = flush(self.s + a * (x - self.s));
        self.s
    }
    #[inline(always)]
    pub fn high(&mut self, x: f64, a: f64) -> f64 {
        x - self.low(x, a)
    }
    pub fn reset(&mut self) {
        self.s = 0.0;
    }
}

/// A tilt around a pivot: lows down and highs up, or the reverse. `undo` is the
/// exact inverse of `run`.
#[derive(Clone, Copy, Default)]
pub struct Tilt {
    s: f64,
}

impl Tilt {
    #[inline]
    pub fn run(&mut self, x: f64, db: f64, a: f64) -> f64 {
        let lp = self.s + a * (x - self.s);
        self.s = flush(lp);
        if db == 0.0 {
            return x;
        }
        let high = gain_fast(db * 0.5);
        lp / high + high * (x - lp)
    }
    #[inline]
    pub fn undo(&mut self, x: f64, db: f64, a: f64) -> f64 {
        if db == 0.0 {
            self.s = flush(self.s + a * (x - self.s));
            return x;
        }
        let high = gain_fast(db * 0.5);
        let k = 1.0 / high - high;
        let y = (x - k * (1.0 - a) * self.s) / (high + k * a);
        self.s = flush(self.s + a * (y - self.s));
        y
    }
    pub fn reset(&mut self) {
        self.s = 0.0;
    }
}

/// Trapezoidal state-variable filter, two side by side: a band pass, or a bell
/// whose gain may move on every piece. At 0 dB the bell is exactly its input.
#[derive(Clone, Copy)]
struct Svf {
    s1: F2,
    s2: F2,
}

impl Default for Svf {
    fn default() -> Svf {
        Svf { s1: F2::splat(0.0), s2: F2::splat(0.0) }
    }
}

/// The coefficients of one bell or band pass.
#[derive(Clone, Copy, Default)]
struct Shape {
    a1: f64,
    a2: f64,
    a3: f64,
    k: f64,
    m1: f64,
}

impl Shape {
    /// `g` is `tan(pi hz / rate)`.
    fn new(g: f64, q: f64, gain_db: f64) -> Shape {
        let amp = gain_fast(gain_db * 0.5);
        let k = 1.0 / (q * amp);
        let a1 = 1.0 / (1.0 + g * (g + k));
        Shape { a1, a2: g * a1, a3: g * g * a1, k, m1: k * (amp * amp - 1.0) }
    }
}

/// Two sets of coefficients, one for each filter of a pair.
#[derive(Clone, Copy)]
struct Shapes {
    a1: F2,
    a2: F2,
    a3: F2,
    k: F2,
    m1: F2,
}

impl Shapes {
    fn new(p: Shape, q: Shape) -> Shapes {
        Shapes { a1: F2::new(p.a1, q.a1), a2: F2::new(p.a2, q.a2), a3: F2::new(p.a3, q.a3), k: F2::new(p.k, q.k), m1: F2::new(p.m1, q.m1) }
    }
}

impl Default for Shapes {
    fn default() -> Shapes {
        Shapes::new(Shape::default(), Shape::default())
    }
}

impl Svf {
    #[inline(always)]
    fn parts(&mut self, x: F2, c: &Shapes) -> F2 {
        let v3 = x - self.s2;
        let v1 = c.a1 * self.s1 + c.a2 * v3;
        let v2 = self.s2 + c.a2 * self.s1 + c.a3 * v3;
        self.s1 = (F2::splat(2.0) * v1 - self.s1).flush();
        self.s2 = (F2::splat(2.0) * v2 - self.s2).flush();
        v1
    }
    #[inline(always)]
    fn bell(&mut self, x: F2, c: &Shapes) -> F2 {
        x + c.m1 * self.parts(x, c)
    }
    #[inline(always)]
    fn band(&mut self, x: F2, c: &Shapes) -> F2 {
        c.k * self.parts(x, c)
    }
}

/// The ducking and range controls, in the order `Duck` reads them. Tools append
/// this list to their own.
macro_rules! with_duck_controls {
    ($($own:expr),* $(,)?) => {
        &[
            $($own,)*
            Control::linear("duck_db", "Duck", "dB", 0.0, 40.0, 0.0, 0.1, "Most the effect is lowered while the dry sound or the key plays."),
            Control::switch("duck_auto", "Automatic duck level", true, "Judges how loud the dry sound or key is by itself, so quiet and loud parts duck alike."),
            Control::linear("duck_threshold_db", "Duck threshold", "dB", -60.0, 0.0, -30.0, 0.1, "Level above which the effect ducks when the automatic duck level is off."),
            Control::log("duck_attack_ms", "Duck attack", "ms", 0.1, 200.0, 10.0, 0.1, "How fast the effect gets out of the way."),
            Control::log("duck_release_ms", "Duck release", "ms", 5.0, 2000.0, 250.0, 1.0, "How fast the effect comes back."),
            Control::linear("clear", "Clear", "", 0.0, 1.0, 0.0, 0.01, "Lowers the effect only in the ranges the dry sound or key is using."),
            Control::linear("clear_max_db", "Clear depth", "dB", 0.0, 24.0, 9.0, 0.1, "Most one range is lowered."),
            Control::log("clear_lo_hz", "Clear from", "Hz", 40.0, 2000.0, 150.0, 1.0, "Lowest range Clear works on."),
            Control::log("clear_hi_hz", "Clear to", "Hz", 500.0, 16000.0, 8000.0, 1.0, "Highest range Clear works on."),
            Control::log("clear_speed_ms", "Clear speed", "ms", 5.0, 1000.0, 80.0, 1.0, "How fast Clear follows the dry sound or key."),
            Control::switch("listen_removed", "Hear removed", false, "Plays only what ducking and Clear take away."),
        ]
    };
}
pub(crate) use with_duck_controls;

/// How many controls `with_duck_controls` appends.
pub const DUCK_CONTROLS: usize = 11;
const BANDS: usize = 10;

/// Keeps an effect out of the way of a lead: the key when one is connected,
/// otherwise the dry sound. Ducking lowers the whole effect; Clear lowers only
/// the ranges the lead occupies.
#[derive(Clone, Default)]
pub struct Duck {
    base: usize,
    /// Whether the last piece followed the lead's level.
    following: bool,
    env: f64,
    loud: f64,
    reduction: f64,
    attack: f64,
    release: f64,
    /// How far a cut moves in one grid step.
    step: f64,
    rise: f64,
    fall: f64,
    /// The band passes that measure the lead, two ranges to a pair.
    centre: [Shapes; BANDS / 2],
    /// `tan(pi hz / rate)` of each range.
    warped: [f64; BANDS],
    q: f64,
    detect: [Svf; BANDS / 2],
    level: [f64; BANDS],
    cut: [f64; BANDS],
    /// One bell a range, both channels side by side.
    bells: [Svf; BANDS],
    shape: [Shapes; BANDS],
    /// The cut each bell's coefficients were made for.
    made: [Option<f64>; BANDS],
}

impl Duck {
    /// `base` is the index of `duck_db` in the tool's controls.
    pub fn new(base: usize) -> Duck {
        Duck { base, ..Duck::default() }
    }
    pub fn reset(&mut self) {
        self.following = false;
        self.env = 0.0;
        self.loud = 0.0;
        self.reduction = 0.0;
        self.detect = Default::default();
        self.level = [0.0; BANDS];
        self.cut = [0.0; BANDS];
        self.bells = Default::default();
        self.shape = Default::default();
        self.made = [None; BANDS];
    }
    pub fn update(&mut self, p: &Params) {
        let at = |i: usize| p.get(self.base + i);
        self.attack = time_coef(at(3), RATE);
        self.release = time_coef(at(4), RATE);
        self.step = 1.0 - pow(1.0 - time_coef(at(9), RATE), CHUNK as f64);
        self.rise = time_coef(2.0, RATE);
        self.fall = time_coef(30.0, RATE);
        let (lo, hi) = (at(7), at(8).max(at(7) * 2.0));
        let ratio = pow(hi / lo, 1.0 / BANDS as f64);
        self.q = sqrt(ratio) / (ratio - 1.0);
        let hz: [f64; BANDS] = core::array::from_fn(|b| lo * pow(ratio, b as f64 + 0.5));
        let warped = hz.map(|hz| tan(PI * hz.min(RATE * 0.45) / RATE));
        if warped != self.warped {
            self.warped = warped;
            self.made = [None; BANDS];
        }
        for (b, pair) in self.centre.iter_mut().enumerate() {
            *pair = Shapes::new(Shape::new(warped[2 * b], self.q, 0.0), Shape::new(warped[2 * b + 1], self.q, 0.0));
        }
    }
    /// True when leaving silent pieces out changes nothing from here on: no
    /// cut is left, and the lead's level has fallen as far as it matters.
    pub fn at_rest(&self) -> bool {
        // Under -60 dB every remembered loudness is judged alike.
        let forgotten = !self.following || (self.env == 0.0 && self.loud < 1e-3);
        forgotten && self.reduction <= 1e-4 && self.clear_db() <= 1e-4
    }
    /// Deepest reduction right now, in dB, for the meters.
    pub fn duck_db(&self) -> f64 {
        self.reduction
    }
    pub fn clear_db(&self) -> f64 {
        self.cut.iter().copied().fold(0.0, f64::max)
    }

    /// Lowers `wet` in place; `lead` is the key or the dry sound, same length.
    /// `frame` is the song position of the first sample.
    pub fn run(&mut self, p: &Params, wet: &mut [[f64; CHUNK]; 2], lead: &[[f64; CHUNK]; 2], n: usize, frame: i64) {
        let at = |i: usize| p.get(self.base + i);
        let (depth, auto, threshold) = (at(0), at(1) >= 0.5, at(2));
        let (clear, most, listen) = (at(5), at(6), at(10) >= 0.5);
        let ducking = depth > 0.0 || self.reduction > 1e-4;
        let clearing = clear > 0.0 || self.clear_db() > 1e-4;
        self.following = ducking;
        if !ducking && !clearing {
            if listen {
                *wet = [[0.0; CHUNK]; 2];
            }
            self.reduction = 0.0;
            self.cut = [0.0; BANDS];
            return;
        }
        let before = if listen { *wet } else { [[0.0; CHUNK]; 2] };
        if clearing {
            for i in 0..n {
                self.hear((lead[0][i] + lead[1][i]) * 0.5);
                // Cuts move on the song's 16-sample grid, however the audio is sliced.
                if (frame + i as i64).rem_euclid(CHUNK as i64) == 0 {
                    self.follow(clear * most);
                }
                let mut both = F2::new(wet[0][i], wet[1][i]);
                for (bell, shape) in self.bells.iter_mut().zip(&self.shape) {
                    both = bell.bell(both, shape);
                }
                (wet[0][i], wet[1][i]) = (both.a(), both.b());
            }
        }
        if ducking {
            // A level follower with a fast rise and a 50 ms fall, then the gain.
            let fall = time_coef(50.0, RATE);
            let forget = time_coef(4000.0, RATE);
            for i in 0..n {
                let peak = lead[0][i].abs().max(lead[1][i].abs());
                let c = if peak > self.env { 1.0 } else { fall };
                self.env = flush(self.env + c * (peak - self.env));
                self.loud = flush(if self.env > self.loud { self.env } else { self.loud + forget * (self.env - self.loud) });
                let level = db_fast(self.env.max(1e-12));
                let over = if auto {
                    // Full depth within 6 dB of how loud the lead has been.
                    let reference = db_fast(self.loud.max(1e-12)).max(-60.0);
                    ((level - (reference - 18.0)) / 12.0).clamp(0.0, 1.0)
                } else {
                    ((level - threshold) / 6.0).clamp(0.0, 1.0)
                };
                let target = over * depth;
                let c = if target > self.reduction { self.attack } else { self.release };
                self.reduction = flush(self.reduction + c * (target - self.reduction));
                let g = gain_fast(-self.reduction);
                wet[0][i] *= g;
                wet[1][i] *= g;
            }
        }
        if listen {
            for (wet, before) in wet.iter_mut().zip(&before) {
                for i in 0..n {
                    wet[i] = before[i] - wet[i];
                }
            }
        }
    }

    /// Measures one sample of the lead per range.
    #[inline]
    fn hear(&mut self, x: f64) {
        let (rise, fall) = (F2::splat(self.rise), F2::splat(self.fall));
        let x = F2::splat(x);
        for (b, (detect, centre)) in self.detect.iter_mut().zip(&self.centre).enumerate() {
            let y = detect.band(x, centre);
            let level = F2::new(self.level[2 * b], self.level[2 * b + 1]);
            let apart = y * y - level;
            let level = (level + apart.pick(0.0, rise, fall) * apart).flush();
            (self.level[2 * b], self.level[2 * b + 1]) = (level.a(), level.b());
        }
    }

    /// Moves each cut toward what the lead asks for, one grid step on.
    fn follow(&mut self, depth: f64) {
        let top = self.level.iter().copied().fold(0.0, f64::max);
        let top_db = 10.0 * log10(top.max(1e-12));
        for b in 0..BANDS {
            let db = 10.0 * log10(self.level[b].max(1e-12));
            // Ranges within 24 dB of the lead's strongest one count, if audible.
            let share = if db > -65.0 { ((db - (top_db - 24.0)) / 18.0).clamp(0.0, 1.0) } else { 0.0 };
            // Neighbouring bells overlap, so each asks for a little less.
            let target = share * depth * 0.7;
            self.cut[b] = flush(self.cut[b] + self.step * (target - self.cut[b]));
            // Most ranges rest, and their bells with them.
            if self.made[b] != Some(self.cut[b]) {
                self.made[b] = Some(self.cut[b]);
                let shape = Shape::new(self.warped[b], self.q, -self.cut[b]);
                self.shape[b] = Shapes::new(shape, shape);
            }
        }
    }
}

/// Faults the tool tests plant, to show each rule can fail, and the harness that
/// feeds a tool pieces of chosen lengths.
#[cfg(test)]
pub(crate) mod planted {
    use std::cell::Cell;

    use crate::auto::AutoBus;
    use crate::testkit::{stereo, Stereo};
    use crate::tool::{Def, Io, Params, Tool, CHUNK};

    #[derive(Clone, Copy, PartialEq, Debug)]
    pub enum Fault {
        None,
        /// A response that is not flat at neutral.
        Uneven,
        /// One sample later than reported.
        Late,
        /// Sound left behind by a reset.
        Leftover,
        /// Never quite silent.
        Hiss,
        /// The control at this index moves in steps of this many dB.
        Stepped(usize, f64),
        /// Asks for memory while playing.
        Allocates,
    }

    thread_local! {
        static FAULT: Cell<Fault> = const { Cell::new(Fault::None) };
        static LAST: Cell<[f32; 2]> = const { Cell::new([0.0; 2]) };
    }

    pub fn plant(fault: Fault) {
        FAULT.with(|f| f.set(fault));
        LAST.with(|l| l.set([0.0; 2]));
    }

    pub fn planted(fault: Fault) -> bool {
        FAULT.with(Cell::get) == fault
    }

    /// Called by the tools after `process`.
    pub fn spoil(io: &mut Io) {
        match FAULT.with(Cell::get) {
            Fault::None | Fault::Leftover => {}
            Fault::Allocates => {
                std::hint::black_box(vec![0u8; 8]);
            }
            Fault::Uneven => {
                for v in io.left.iter_mut().chain(io.right.iter_mut()) {
                    *v *= 1.0001;
                }
            }
            Fault::Late => {
                let mut last = LAST.with(Cell::get);
                for i in 0..io.len() {
                    core::mem::swap(&mut io.left[i], &mut last[0]);
                    core::mem::swap(&mut io.right[i], &mut last[1]);
                }
                LAST.with(|l| l.set(last));
            }
            Fault::Hiss => {
                for v in io.left.iter_mut().chain(io.right.iter_mut()) {
                    *v += 1e-20;
                }
            }
            Fault::Stepped(control, quantum) => {
                let v = io.params.get(control);
                let gain = crate::math::db_to_lin(crate::math::round(v / quantum) * quantum - v) as f32;
                for v in io.left.iter_mut().chain(io.right.iter_mut()) {
                    *v *= gain;
                }
            }
        }
    }

    /// Playing, replaying stored values and moving every control that may be
    /// automated ask for no memory.
    pub fn check_allocations(def: &Def, params: &str) -> Result<(), String> {
        let mut g = crate::testkit::build(&crate::testkit::one_tool(def.kind, params, "", def.key))?;
        let noisy = crate::testkit::noise(crate::graph::BLOCK, 1, -12.0);
        let play = |g: &mut crate::graph::Graph, blocks: usize, when: &str| {
            let before = crate::graph_tests::allocations();
            for _ in 0..blocks {
                for k in 0..g.ext.len() {
                    for c in 0..2 {
                        g.ext[k][c * crate::graph::BLOCK..(c + 1) * crate::graph::BLOCK].copy_from_slice(&noisy[c]);
                    }
                }
                g.run();
            }
            match crate::graph_tests::allocations() - before {
                0 => Ok(()),
                n => Err(format!("{when}: {n} allocations")),
            }
        };
        play(&mut g, 1500, "playing")?;
        g.solve();
        g.seek(0);
        play(&mut g, 1500, "replaying")?;
        let node = g.tool_names()[0].0;
        for (i, c) in def.controls.iter().enumerate().filter(|(_, c)| c.automatable) {
            for value in [c.max, c.min] {
                g.set(node, crate::session::Target::Top(i), value);
                play(&mut g, 40, c.name)?;
            }
        }
        Ok(())
    }

    /// Default values of a tool with `set` applied, and items for its group.
    pub fn params(def: &Def, set: &[(&str, f64)], items: &[&[(&str, f64)]]) -> Params {
        let value = |c: &crate::tool::Control, set: &[(&str, f64)]| set.iter().find(|s| s.0 == c.name).map_or(c.default, |s| s.1);
        let top = def.controls.iter().map(|c| value(c, set)).collect();
        let groups = def.groups.iter().map(|g| (g.controls.len(), items.iter().map(|i| g.controls.iter().map(|c| value(c, i)).collect()).collect())).collect();
        Params::new(top, groups)
    }

    /// Runs a tool alone over `x`, in pieces of at most `longest` samples that
    /// never cross the song's 16-sample grid.
    pub fn in_pieces(tool: &mut dyn Tool, params: &Params, x: &Stereo, longest: usize) -> Stereo {
        tool.reset();
        tool.update(params);
        let mut auto = AutoBus::new(1, 96_000.0);
        auto.room(64);
        let mut meters = [0.0f32; 8];
        let mut out = x.clone();
        let mut at = 0;
        while at < x[0].len() {
            let n = longest.min(CHUNK - at % CHUNK).min(x[0].len() - at);
            let [left, right] = &mut out;
            let mut io = Io { left: &mut left[at..at + n], right: &mut right[at..at + n], params, keys: &[None], meters: &mut meters, auto: &mut auto, frame: at as i64, quarter: 24_000.0, own_gain_db: 0.0 };
            tool.process(&mut io);
            at += n;
        }
        out
    }

    /// The same sound whatever the piece length.
    pub fn check_pieces(make: &mut dyn FnMut() -> Box<dyn Tool>, params: &Params) -> Result<(), String> {
        let x = stereo(24_000, |i| {
            let v = if i % 6000 < 2500 { (0.4 * (i as f64 * 0.09).sin()) as f32 } else { 0.0 };
            (v, v * 0.7)
        });
        let whole = in_pieces(make().as_mut(), params, &x, CHUNK);
        for longest in [1, 5] {
            let cut = in_pieces(make().as_mut(), params, &x, longest);
            let (worst, at) = crate::testkit::max_difference(&whole, &cut);
            if worst != 0.0 {
                return Err(format!("pieces of {longest}: differs by {worst} at sample {at}"));
            }
        }
        Ok(())
    }

    /// Leaving `process` out while the input is silent and the tool says it has
    /// settled, as the core does, changes no sample. Sound, `silence` samples of
    /// nothing, then sound again; the tool must have rested in between.
    pub fn check_rest(make: &mut dyn FnMut() -> Box<dyn Tool>, params: &Params, silence: usize) -> Result<(), String> {
        let x = stereo(2400 + silence + 9600, |i| {
            let v = if i < 2400 || i >= 2400 + silence { (0.002 * (i as f64 * 0.09).sin()) as f32 } else { 0.0 };
            (v, v * 0.7)
        });
        let always = in_pieces(make().as_mut(), params, &x, CHUNK);
        let mut tool = make();
        tool.reset();
        tool.update(params);
        let mut auto = AutoBus::new(1, 96_000.0);
        auto.room(64);
        let mut meters = [0.0f32; 8];
        let mut out = x.clone();
        let mut rested = 0;
        for at in (0..x[0].len()).step_by(CHUNK) {
            let n = CHUNK.min(x[0].len() - at);
            let [left, right] = &mut out;
            let mut io = Io { left: &mut left[at..at + n], right: &mut right[at..at + n], params, keys: &[None], meters: &mut meters, auto: &mut auto, frame: at as i64, quarter: 24_000.0, own_gain_db: 0.0 };
            if io.left.iter().chain(io.right.iter()).all(|&v| v == 0.0) && tool.settled() {
                rested += n;
            } else {
                tool.process(&mut io);
            }
        }
        if rested == 0 {
            return Err("the tool never rested".into());
        }
        match crate::testkit::max_difference(&always, &out) {
            (0.0, _) => Ok(()),
            (worst, at) => Err(format!("resting changes the sound by {worst} at sample {at}")),
        }
    }

    /// A tool that says it has settled while it is still ringing, for the check
    /// above to catch.
    pub struct Eager(pub Box<dyn Tool>);

    impl Tool for Eager {
        fn reset(&mut self) {
            self.0.reset();
        }
        fn update(&mut self, p: &Params) {
            self.0.update(p);
        }
        fn process(&mut self, io: &mut Io) {
            self.0.process(io);
        }
        fn settled(&self) -> bool {
            true
        }
    }

    /// A tool that does its work once per call, for the check above to catch.
    pub struct PerCall(pub u32);

    impl Tool for PerCall {
        fn reset(&mut self) {
            self.0 = 0;
        }
        fn process(&mut self, io: &mut Io) {
            self.0 += 1;
            for v in io.left.iter_mut() {
                *v *= 1.0 - (self.0 % 7) as f32 * 0.01;
            }
        }
    }
}
