//! Splits a stereo signal into up to six bands that add back flat.
//!
//! Minimum phase: Linkwitz-Riley crossovers (S. H. Linkwitz, "Active crossover
//! networks for noncoincident drivers", JAES 24(1), 1976) in a tree, each lower
//! band passed through the all passes of the splits above it, so the sum is an
//! all pass with a flat level. Sections are trapezoidal state variable filters
//! (A. Simper, 2013).
//!
//! Linear phase: the same magnitudes, 1 / (1 + (f / fc)^n), as windowed finite
//! responses (J. F. Kaiser's window, 1974), run as uniformly partitioned fast
//! convolution (W. G. Gardner, "Efficient convolution without input-output
//! delay", JAES 43(3), 1995). Each band is the difference of two neighbouring
//! low passes, so the sum is the input, delayed.

#[path = "fft.rs"]
pub mod fft;

use crate::math::{flush, pow, sqrt, tan, PI};
use crate::tool::{CHUNK, RATE, TURNS};
use fft::Fft;

pub const BANDS: usize = 6;
pub const SPLITS: usize = BANDS - 1;
/// A piece of sound split into `[band][side][sample]`.
pub type Bands = [[[f64; CHUNK]; 2]; BANDS];

const TAPS: usize = 4095;
const CENTRE: usize = TAPS / 2;
const PART: usize = 128;
const PARTS: usize = 32;
const SIZE: usize = 2 * PART;
const DESIGN: usize = 8192;
/// Silent samples after which a linear split holds nothing but zeros.
pub const LINEAR_TAIL: usize = PARTS * PART + LINEAR_DELAY + PART;
/// Delay of the linear-phase split in samples.
pub const LINEAR_DELAY: usize = CENTRE + PART;
/// Partitions after a start or a jump whose output lies before the place played
/// from, so it is never heard.
const UNHEARD: u32 = (LINEAR_DELAY / PART) as u32;
/// Partition responses transformed in one unit of a build.
const PER_UNIT: usize = 4;
/// Units of work in building one split's response, each about as long.
const UNITS: usize = 1 + (DESIGN.trailing_zeros() as usize - 1) + 1 + PARTS / PER_UNIT;
/// Units per partition when new split points arrive while the sound plays.
const PACE: usize = 2;

/// Section Qs of one low or high pass for slopes of 12, 24 and 48 dB per octave.
fn sections(order: usize) -> &'static [f64] {
    const H: f64 = core::f64::consts::FRAC_1_SQRT_2;
    match order {
        2 => &[0.5],
        8 => &[0.541196100146197, 1.306562964876377, 0.541196100146197, 1.306562964876377],
        _ => &[H, H],
    }
}

struct Kernels {
    fft: Fft,
    design: Fft,
    re: Vec<f32>,
    im: Vec<f32>,
    taps: Vec<f64>,
    window: Vec<f64>,
    /// Spectrum of every partition of every split's low pass. Single precision
    /// is enough: the bands are differences, so they still add back exactly.
    spectra: Vec<Vec<Bins>>,
    /// The partitions of each split that hold anything: first and one past last.
    spans: [(usize, usize); SPLITS],
    /// Responses being built, and what they will take over as.
    next: Vec<Vec<Bins>>,
    next_spans: [(usize, usize); SPLITS],
    /// The sum of the taps being turned into partitions.
    sum: f64,
    /// The response being built (split, split point, order) and its next unit.
    job: Option<(usize, f64, usize)>,
    at: usize,
    ready: [(f64, usize); SPLITS],
}

/// One block of spectrum. With the left side as the real part and the right side
/// as the imaginary part of the input, one transform and one product serve both.
#[derive(Clone, Copy)]
struct Bins {
    re: [f32; SIZE],
    im: [f32; SIZE],
}

const SILENT: Bins = Bins { re: [0.0; SIZE], im: [0.0; SIZE] };

fn bessel0(x: f64) -> f64 {
    let (mut sum, mut term) = (1.0, 1.0);
    for k in 1..32 {
        term *= (x / (2.0 * k as f64)) * (x / (2.0 * k as f64));
        sum += term;
    }
    sum
}

impl Kernels {
    fn new() -> Kernels {
        let beta = 8.0;
        let norm = bessel0(beta);
        let window = (0..TAPS).map(|i| {
            let t = i as f64 / CENTRE as f64 - 1.0;
            bessel0(beta * sqrt((1.0 - t * t).max(0.0))) / norm
        });
        Kernels {
            fft: Fft::new(SIZE),
            design: Fft::new(DESIGN),
            re: vec![0.0; DESIGN],
            im: vec![0.0; DESIGN],
            taps: vec![0.0; TAPS],
            window: window.collect(),
            spectra: (0..SPLITS).map(|_| vec![SILENT; PARTS]).collect(),
            spans: [(0, PARTS); SPLITS],
            next: (0..SPLITS).map(|_| vec![SILENT; PARTS]).collect(),
            next_spans: [(0, PARTS); SPLITS],
            sum: 0.0,
            job: None,
            at: 0,
            ready: [(0.0, 0); SPLITS],
        }
    }

    /// One unit of the response of a low pass at `hz`, built into `next`.
    fn unit(&mut self, split: usize, hz: f64, order: usize, unit: usize) {
        let turns = self.design.steps();
        if unit == 0 {
            for k in 0..=DESIGN / 2 {
                let f = k as f64 * RATE / DESIGN as f64;
                // The order is 2, 4 or 8, so squaring does it, far faster than `pow`.
                let mut power = (f / hz) * (f / hz);
                for _ in 1..order.trailing_zeros() {
                    power *= power;
                }
                let v = (1.0 / (1.0 + power)) as f32;
                self.re[k] = v;
                if k > 0 && k < DESIGN / 2 {
                    self.re[DESIGN - k] = v;
                }
            }
            self.im.fill(0.0);
        } else if unit <= turns {
            // The inverse transform: the two parts swapped.
            self.design.step(&mut self.im, &mut self.re, unit - 1);
        } else if unit == turns + 1 {
            let scale = 1.0 / DESIGN as f32;
            let mut sum = 0.0;
            for i in 0..TAPS {
                let v = (self.re[(i + DESIGN - CENTRE) % DESIGN] * scale) as f64 * self.window[i];
                self.taps[i] = v;
                sum += v;
            }
            self.sum = sum;
            // A response dies away long before its reserved length unless the
            // split is very low; taps 140 dB under the largest are left out.
            let floor = 1e-7 * self.taps.iter().fold(0.0f64, |m, v| m.max(v.abs()));
            let first = self.taps.iter().position(|v| v.abs() > floor).unwrap_or(0);
            let last = self.taps.iter().rposition(|v| v.abs() > floor).unwrap_or(0);
            self.next_spans[split] = (first / PART, last / PART + 1);
        } else {
            let from = (unit - turns - 2) * PER_UNIT;
            for p in from..from + PER_UNIT {
                let out = &mut self.next[split][p];
                out.re.fill(0.0);
                out.im.fill(0.0);
                for i in 0..PART {
                    out.re[i] = (self.taps.get(p * PART + i).copied().unwrap_or(0.0) / self.sum) as f32;
                }
                self.fft.run(&mut out.re, &mut out.im);
            }
        }
    }
}

/// What is shared by every signal split the same way.
pub struct Design {
    linear: bool,
    splits: [f64; SPLITS],
    count: usize,
    order: usize,
    built: [(f64, usize); SPLITS],
    kernels: Option<Box<Kernels>>,
    /// The split points come from the whole song: new ones may take a while.
    gradual: bool,
    pub version: u32,
}

impl Design {
    pub fn new(linear: bool) -> Design {
        Design { linear, splits: [1000.0; SPLITS], count: 0, order: 4, built: [(0.0, 0); SPLITS], kernels: linear.then(|| Box::new(Kernels::new())), gradual: false, version: 0 }
    }

    pub fn latency(&self) -> usize {
        if self.linear {
            LINEAR_DELAY
        } else {
            0
        }
    }

    /// Band count and split points, kept in order and at least a tenth apart.
    pub fn set(&mut self, bands: usize, splits: &[f64; SPLITS], order: usize, gradual: bool) {
        self.gradual = gradual;
        let count = bands.clamp(1, BANDS) - 1;
        let mut s = *splits;
        for i in 1..count {
            s[i] = s[i].max(s[i - 1] * 1.1);
        }
        for i in (0..count).rev() {
            s[i] = s[i].min(20000.0 / pow(1.1, (count - 1 - i) as f64));
        }
        if count != self.count || order != self.order || s != self.splits {
            self.count = count;
            self.order = order;
            self.splits = s;
            self.version += 1;
        }
    }

    /// A split that turns the phase of what passes it: minimum phase, with at
    /// least one split point.
    pub fn turns(&self) -> bool {
        !self.linear && self.count > 0
    }

    /// The split points in use, after ordering.
    pub fn splits(&self) -> [f64; SPLITS] {
        self.splits
    }

    /// A response still waits to be built or taken over.
    pub fn building(&self) -> bool {
        self.kernels.is_some() && (0..self.count).any(|i| self.built[i] != (self.splits[i], self.order))
    }

    /// Works on the responses that moved and takes them over, all together,
    /// once every one is built. Called once per partition: `unheard` counts the
    /// partitions left, this one included, before the output is heard. Zero
    /// means it is heard now.
    pub fn refresh(&mut self, unheard: u32) {
        let Some(k) = &mut self.kernels else { return };
        let (count, order) = (self.count, self.order);
        let want = |i: usize| (self.splits[i], order);
        let owed = (0..count).filter(|&i| self.built[i] != want(i) && k.ready[i] != want(i)).count() * UNITS;
        let done = k.job.filter(|&(i, hz, o)| i < count && want(i) == (hz, o)).map_or(0, |_| k.at);
        let owed = owed.saturating_sub(done);
        let mut quota = if unheard > 0 {
            owed.div_ceil(unheard as usize)
        } else if self.gradual {
            PACE.min(owed)
        } else {
            owed
        };
        while quota > 0 {
            let i = match k.job {
                Some((i, hz, o)) if i < count && want(i) == (hz, o) => i,
                _ => {
                    let Some(i) = (0..count).find(|&i| self.built[i] != want(i) && k.ready[i] != want(i)) else { break };
                    k.job = Some((i, self.splits[i], order));
                    k.at = 0;
                    // Its old response in waiting is being written over.
                    k.ready[i] = (0.0, 0);
                    i
                }
            };
            k.unit(i, self.splits[i], order, k.at);
            k.at += 1;
            quota -= 1;
            if k.at == UNITS {
                k.ready[i] = want(i);
                k.job = None;
            }
        }
        if (0..count).all(|i| self.built[i] == want(i) || k.ready[i] == want(i)) {
            for i in 0..count {
                if self.built[i] != want(i) {
                    core::mem::swap(&mut k.spectra[i], &mut k.next[i]);
                    k.spans[i] = k.next_spans[i];
                    self.built[i] = want(i);
                    k.ready[i] = (0.0, 0);
                }
            }
        }
    }
}

/// A state variable filter section for both sides at once: the same
/// arithmetic on two numbers, which the build turns into one vector operation.
#[derive(Clone, Copy, Default)]
struct Pair {
    /// Each coefficient twice, ready as a vector.
    a1: [f64; 2],
    a2: [f64; 2],
    a3: [f64; 2],
    k: [f64; 2],
    s1: [f64; 2],
    s2: [f64; 2],
}

impl Pair {
    fn tune(&mut self, hz: f64, q: f64) {
        let g = tan(PI * hz.clamp(5.0, RATE * 0.49) / RATE);
        let k = 1.0 / q;
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        self.k = [k; 2];
        self.a1 = [a1; 2];
        self.a2 = [a2; 2];
        self.a3 = [g * a2; 2];
    }
    fn clear(&mut self) {
        self.s1 = [0.0; 2];
        self.s2 = [0.0; 2];
    }
    /// Drops what has decayed away. Once in sixteen samples is enough: nothing
    /// can fall from here to a denormal within them.
    #[inline(always)]
    fn settle(&mut self) {
        self.s1 = self.s1.map(flush);
        self.s2 = self.s2.map(flush);
    }
    /// Returns (low pass, band pass, high pass).
    #[inline(always)]
    fn tick(&mut self, x: [f64; 2]) -> ([f64; 2], [f64; 2], [f64; 2]) {
        let (mut low, mut band, mut high) = ([0.0; 2], [0.0; 2], [0.0; 2]);
        for c in 0..2 {
            let v3 = x[c] - self.s2[c];
            let v1 = self.a1[c] * self.s1[c] + self.a2[c] * v3;
            let v2 = self.s2[c] + self.a2[c] * self.s1[c] + self.a3[c] * v3;
            self.s1[c] = 2.0 * v1 - self.s1[c];
            self.s2[c] = 2.0 * v2 - self.s2[c];
            low[c] = v2;
            band[c] = v1;
            high[c] = x[c] - self.k[c] * v1 - v2;
        }
        (low, band, high)
    }
}

/// `x` minus `k` times `y`, side by side.
#[inline(always)]
fn less(x: [f64; 2], k: f64, y: [f64; 2]) -> [f64; 2] {
    [x[0] - k * y[0], x[1] - k * y[1]]
}

#[derive(Clone, Copy, Default)]
struct Split {
    first: Pair,
    low: [Pair; 3],
    high: [Pair; 3],
}

struct Tree {
    splits: [Split; SPLITS],
    /// All passes: `[band][split above it][section]`.
    passes: [[[Pair; 2]; SPLITS]; SPLITS],
}

struct Partitions {
    input: [[f32; SIZE]; 2],
    /// Input spectra, newest at `head`.
    past: Vec<Bins>,
    head: usize,
    at: usize,
    /// Low-pass outputs of the last partition, per split and side.
    out: Vec<[f32; PART]>,
    dry: [Vec<f64>; 2],
    dry_at: usize,
    /// Partitions finished since the start or the last jump.
    age: u32,
}

/// The running state of one signal being split.
pub struct Signal {
    tree: Box<Tree>,
    /// Scratch of the minimum phase split: the bands, then what is left.
    pairs: Box<[[[f64; 2]; CHUNK]; BANDS + 1]>,
    lin: Option<Box<Partitions>>,
    version: u32,
    /// Samples since the filters last dropped what had decayed away.
    settled_for: usize,
    /// The one band to work out, for a key that feeds a single band.
    pub only: Option<usize>,
    /// The signal whose partitions pace the building of the responses.
    pub leads: bool,
}

impl Signal {
    pub fn new(design: &Design) -> Signal {
        let lin = design.linear.then(|| {
            Box::new(Partitions {
                input: [[0.0; SIZE]; 2],
                past: vec![SILENT; PARTS],
                head: 0,
                at: 0,
                out: vec![[0.0; PART]; 2 * SPLITS],
                dry: [vec![0.0; LINEAR_DELAY], vec![0.0; LINEAR_DELAY]],
                dry_at: 0,
                age: 0,
            })
        });
        let pairs = Box::new([[[0.0; 2]; CHUNK]; BANDS + 1]);
        Signal { tree: Box::new(Tree { splits: [Split::default(); SPLITS], passes: [[[Pair::default(); 2]; SPLITS]; SPLITS] }), pairs, lin, version: u32::MAX, settled_for: 0, only: None, leads: false }
    }

    /// No filter holds anything of earlier sound. Linear phase keeps no filter
    /// state: there the owner counts the silent samples.
    pub fn still(&self) -> bool {
        let t = &*self.tree;
        let splits = t.splits.iter().flat_map(|s| core::iter::once(&s.first).chain(&s.low).chain(&s.high));
        self.lin.is_some() || splits.chain(t.passes.iter().flatten().flatten()).all(|f| f.s1 == [0.0; 2] && f.s2 == [0.0; 2])
    }

    /// Passes over `n` silent samples once nothing is left in the split.
    pub fn idle(&mut self, n: usize) {
        self.settled_for = (self.settled_for + n) % CHUNK;
        if let Some(p) = &mut self.lin {
            p.at = (p.at + n) % PART;
            p.dry_at = (p.dry_at + n) % LINEAR_DELAY;
        }
    }

    pub fn clear(&mut self) {
        self.settled_for = 0;
        let t = &mut *self.tree;
        for s in t.splits.iter_mut() {
            s.first.clear();
            s.low.iter_mut().chain(s.high.iter_mut()).for_each(Pair::clear);
        }
        t.passes.iter_mut().flatten().flatten().for_each(Pair::clear);
        if let Some(p) = &mut self.lin {
            p.input = [[0.0; SIZE]; 2];
            p.past.fill(SILENT);
            p.head = 0;
            p.at = 0;
            p.out.fill([0.0; PART]);
            p.dry[0].fill(0.0);
            p.dry[1].fill(0.0);
            p.dry_at = 0;
            p.age = 0;
        }
    }

    fn tune(&mut self, d: &Design) {
        self.version = d.version;
        let q = sections(d.order);
        for (j, s) in self.tree.splits.iter_mut().enumerate() {
            let hz = d.splits[j];
            s.first.tune(hz, q[0]);
            for (k, f) in s.low.iter_mut().zip(&mut s.high).enumerate() {
                let q = q.get(k + 1).copied().unwrap_or(q[0]);
                f.0.tune(hz, q);
                f.1.tune(hz, q);
            }
        }
        for band in self.tree.passes.iter_mut() {
            for (j, pass) in band.iter_mut().enumerate() {
                for (k, f) in pass.iter_mut().enumerate() {
                    f.tune(d.splits[j], q.get(k).copied().unwrap_or(q[0]));
                }
            }
        }
    }

    /// One set of filters for each sound the core asks to have turned.
    pub fn turns(d: &Design) -> [Signal; TURNS] {
        core::array::from_fn(|_| Signal::new(d))
    }

    /// `piece` split and summed again with nothing done to the bands: the sound
    /// as the split turns it. False, and nothing done, when it turns nothing.
    pub fn turn(&mut self, d: &mut Design, piece: &mut [[f32; CHUNK]; 2], n: usize) -> bool {
        if !d.turns() {
            return false;
        }
        let mut x = [[0.0; CHUNK]; 2];
        for c in 0..2 {
            for i in 0..n {
                x[c][i] = piece[c][i] as f64;
            }
        }
        let mut bands: Bands = [[[0.0; CHUNK]; 2]; BANDS];
        self.run(d, &x, n, &mut bands);
        for c in 0..2 {
            for i in 0..n {
                piece[c][i] = bands[..=d.count].iter().map(|b| b[c][i]).sum::<f64>() as f32;
            }
        }
        true
    }

    /// Splits `n` stereo samples into `[band][side]`. One stage at a time runs
    /// over the whole piece, which keeps the inner loops short.
    pub fn run(&mut self, d: &mut Design, x: &[[f64; CHUNK]; 2], n: usize, out: &mut Bands) {
        if d.linear {
            for i in 0..n {
                let bands = self.tick_linear(d, [x[0][i], x[1][i]]);
                for (to, from) in out.iter_mut().zip(bands) {
                    to[0][i] = from[0];
                    to[1][i] = from[1];
                }
            }
            return;
        }
        if self.version != d.version {
            self.tune(d);
        }
        let count = d.count;
        let extra = sections(d.order).len() - 1;
        let only = self.only.map(|b| b.min(count));
        let last = only.map_or(count, |b| (b + 1).min(count));
        // The sample of this piece after which the filters drop what has
        // decayed away. It is counted in samples, so that the result does not
        // depend on where the pieces are cut.
        let settle = CHUNK - 1 - self.settled_for;
        self.settled_for = (self.settled_for + n) % CHUNK;
        // Inside, a stereo sample stays one pair, which is one vector; the
        // bands are laid out by side once, at the end.
        let Signal { tree, pairs, .. } = self;
        let rest = &mut pairs[BANDS];
        for (i, r) in rest[..n].iter_mut().enumerate() {
            *r = [x[0][i], x[1][i]];
        }
        for j in 0..last {
            // A single band needs the high side below it and the low side at it.
            let want = [only.is_none_or(|b| j == b), only.is_none_or(|b| j < b)];
            // Lower bands get the phase of the splits above them.
            let below = match only {
                None => 0..j,
                Some(b) if b < j => b..b + 1,
                Some(_) => 0..0,
            };
            // The number of sections is fixed inside each loop, so the filters
            // of a split run side by side.
            match (d.order, extra) {
                (2, _) => tree.stage::<0, 2>(j, want, below, pairs, n, settle),
                (8, _) => tree.stage::<3, 8>(j, want, below, pairs, n, settle),
                _ => tree.stage::<1, 4>(j, want, below, pairs, n, settle),
            }
        }
        if !only.is_some_and(|b| b < count) {
            pairs[last] = pairs[BANDS];
        }
        let made = only.map_or(0..count + 1, |b| b..b + 1);
        for b in made {
            let [left, right] = &mut out[b];
            for (k, v) in pairs[b].iter().enumerate() {
                left[k] = v[0];
                right[k] = v[1];
            }
        }
    }
}

impl Tree {

    /// One split over a piece: `rest` goes in, the low side lands in band `j`
    /// and the high side stays in `rest`. The bands in `below` pass the all
    /// pass of this split in the same loop, since their filters wait for
    /// nothing here.
    fn stage<const EXTRA: usize, const ORDER: usize>(&mut self, j: usize, want: [bool; 2], below: core::ops::Range<usize>, pairs: &mut [[[f64; 2]; CHUNK]; BANDS + 1], n: usize, settle: usize) {
        let [bands @ .., rest] = pairs;
        let s = &mut self.splits[j];
        let mut first = s.first;
        let mut low: [Pair; EXTRA] = core::array::from_fn(|k| s.low[k]);
        let mut high: [Pair; EXTRA] = core::array::from_fn(|k| s.high[k]);
        let sign = if ORDER == 2 { -1.0 } else { 1.0 };
        for (k, r) in rest[..n].iter_mut().enumerate() {
            let (mut lo, _, hi) = first.tick(*r);
            let mut up = [sign * hi[0], sign * hi[1]];
            if want[0] {
                for f in &mut low {
                    lo = f.tick(lo).0;
                }
            }
            if want[1] {
                for f in &mut high {
                    up = f.tick(up).2;
                }
            }
            *r = up;
            for i in below.clone() {
                let v = bands[i][k];
                let pass = &mut self.passes[i][j];
                let y = match ORDER {
                    2 => {
                        let (l, _, h) = pass[0].tick(v);
                        less(l, 1.0, h)
                    }
                    8 => {
                        let a = less(v, 2.0 / sections(8)[0], pass[0].tick(v).1);
                        less(a, 2.0 / sections(8)[1], pass[1].tick(a).1)
                    }
                    _ => less(v, 2.0 * core::f64::consts::SQRT_2, pass[0].tick(v).1),
                };
                bands[i][k] = y;
            }
            bands[j][k] = lo;
            if k == settle {
                first.settle();
                low.iter_mut().chain(high.iter_mut()).for_each(Pair::settle);
                for i in below.clone() {
                    self.passes[i][j].iter_mut().for_each(Pair::settle);
                }
            }
        }
        s.first = first;
        for (to, from) in s.low.iter_mut().zip(low) {
            *to = from;
        }
        for (to, from) in s.high.iter_mut().zip(high) {
            *to = from;
        }
    }
}

impl Signal {

    fn tick_linear(&mut self, d: &mut Design, x: [f64; 2]) -> [[f64; 2]; BANDS] {
        let p = self.lin.as_mut().expect("a linear design has partitions");
        let count = d.count;
        let mut out = [[0.0; 2]; BANDS];
        for c in 0..2 {
            let delayed = p.dry[c][p.dry_at];
            p.dry[c][p.dry_at] = x[c];
            let mut below = 0.0;
            for j in 0..count {
                let low = p.out[c * SPLITS + j][p.at] as f64;
                out[j][c] = low - below;
                below = low;
            }
            out[count][c] = delayed - below;
            p.input[c][PART + p.at] = x[c] as f32;
        }
        p.dry_at = (p.dry_at + 1) % LINEAR_DELAY;
        p.at += 1;
        if p.at == PART {
            p.at = 0;
            p.age = p.age.saturating_add(1);
            let heard = p.age >= UNHEARD;
            if self.leads {
                d.refresh(UNHEARD.saturating_sub(p.age));
            }
            self.convolve(d, heard);
        }
        out
    }

    /// Takes the last partition in and, when its output is heard, works out the
    /// low passes over it.
    fn convolve(&mut self, d: &mut Design, heard: bool) {
        let p = self.lin.as_mut().expect("partitions");
        let k = d.kernels.as_ref().expect("kernels");
        p.head = (p.head + PARTS - 1) % PARTS;
        let now = &mut p.past[p.head];
        now.re = p.input[0];
        now.im = p.input[1];
        k.fft.run(&mut now.re, &mut now.im);
        p.input[0].copy_within(PART.., 0);
        p.input[1].copy_within(PART.., 0);
        if !heard {
            return;
        }
        for j in 0..d.count {
            // A split is needed by the band under it and the band over it.
            if self.only.is_some_and(|b| j != b && j + 1 != b) {
                continue;
            }
            let mut sum = SILENT;
            for part in k.spans[j].0..k.spans[j].1 {
                let x = &p.past[(p.head + part) % PARTS];
                let h = &k.spectra[j][part];
                for ((((sr, si), (&xr, &xi)), &hr), &hi) in sum.re.iter_mut().zip(sum.im.iter_mut()).zip(x.re.iter().zip(&x.im)).zip(&h.re).zip(&h.im) {
                    *sr += xr * hr - xi * hi;
                    *si += xr * hi + xi * hr;
                }
            }
            k.fft.back(&mut sum.re, &mut sum.im);
            p.out[j].copy_from_slice(&sum.re[PART..]);
            p.out[SPLITS + j].copy_from_slice(&sum.im[PART..]);
        }
    }
}
