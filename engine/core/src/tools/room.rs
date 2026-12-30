//! `paw:room`: the track steps back only in the ranges and moments where it
//! covers a lead heard on the key input. Owner: part F.
//!
//! **Route.** Third-octave peaking filters in series, their gains moved by a
//! detector on the same bands. It adds no delay. A short-time spectrum route
//! was measured against it and added 512 to 2048 samples of delay, spread cuts
//! into low ranges the lead never reaches, and started cutting before the lead.
//!
//! **What "covers" means here (approximate).** A range is the lead's while the
//! lead sounds in it. There the core asks whether this track, spread to
//! neighbouring bands the way masking spreads (steeply downward, gently
//! upward), comes within `margin_db` of the lead. The excess is the cut.
//!
//! **Ranges the lead does not cover stay as they are.** A third-octave filter
//! reaches into its neighbours, so the cut may only rise gradually from the
//! edge of the lead's range: `EDGE_DB` in its outermost band and `SLOPE_DB`
//! more in each band further in. With that shape the neighbouring third octave
//! and everything beyond it stay within 0.2 dB at every setting. A lead only
//! one or two bands wide therefore gets `EDGE_DB` at most.
//!
//! A band is the lead's once it has sounded there for `HOLD_HOPS` grid steps
//! (32 ms). The start of a note rings every detector for a few milliseconds,
//! and cutting on that would reach ranges the lead never plays in.
//!
//! **As heard.** The track's own fader comes from the core. The lead is heard
//! after its fader when the key taps `fader`; with the default tap it is taken
//! after its tools.
//!
//! **Load.** Instances that hear the same lead analyse it once between them.
//! This track is analysed at a quarter and a sixteenth of the rate below 3 kHz
//! and 600 Hz, and not at all while the lead has been silent long enough for
//! every cut to be gone. Filters that do nothing are not run.
//!
//! Published work used:
//! - filters: A. Simper, "Solving the continuous SVF equations using
//!   trapezoidal integration and equivalent currents", 2013;
//! - gains of overlapping filters solved together: V. Välimäki and J. Liski,
//!   "Accurate cascade graphic equalizer", IEEE Signal Processing Letters, 2017;
//! - upward spread of masking: E. Zwicker and H. Fastl, "Psychoacoustics";
//! - decimation: a windowed-sinc low-pass, J. F. Kaiser, "Nonrecursive digital
//!   filter design using the I0-sinh window function", 1974.

use std::cell::RefCell;

use crate::math::{db_fast, exp, flush, gain_fast, pow, sin, tan, time_coef, PI};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE};

/// Third-octave bands from 63 Hz to 16 kHz.
pub const BANDS: usize = 25;
/// Filters at 40 and 50 Hz that are never asked to cut: they take back what the
/// skirts of the others add up to below the lowest band.
const COMP: usize = 2;
const FILTERS: usize = BANDS + COMP;
/// The cut allowed in the outermost band of the lead's range, and how much more
/// each band further in may have.
const EDGE_DB: f64 = 2.0;
const SLOPE_DB: f64 = 4.0;
/// Grid steps a band must have sounded before it counts as the lead's.
const HOLD_HOPS: usize = 24;
/// A filter asked for less than this is left out.
const IDLE_DB: f64 = 0.02;
/// Bands below the first of these are analysed at a sixteenth of the rate,
/// below the second at a quarter.
const LOW: usize = 10;
const MID: usize = 17;
/// Width of every filter: one third of an octave.
const Q: f64 = 4.318;
/// Gains and targets change on this grid of the song position (1.3 ms).
const HOP: i64 = 64;
/// A filter is designed again once its gain has moved this far.
const REDESIGN_DB: f64 = 0.01;
/// Listening to the cuts fades over 10 ms.
const FADE: f64 = 1.0 / 480.0;

/// Masking falls by this much per band above the band that masks.
const SPREAD_UP: f64 = 12.0;
/// And by this much per band below it.
const SPREAD_DOWN: f64 = 27.0;
/// A lead band this far under the lead's loudest band counts as silent.
const LEAD_RANGE: f64 = 20.0;
/// The loudest lead band is remembered and falls by this per second.
const HOLD_FALL: f64 = 90.0;
/// What one detector band picks up from a sound one and two bands away, dB down.
const LEAK: [f64; 2] = [14.0, 25.0];
/// This track's bands below this level are left alone, dBFS.
const OWN_FLOOR: f64 = -75.0;
const KNEE: f64 = 6.0;

const AMOUNT: usize = 0;
const MAX_CUT: usize = 1;
const MARGIN: usize = 2;
const LO: usize = 3;
const HI: usize = 4;
const ATTACK: usize = 5;
const RELEASE: usize = 6;
const MODE: usize = 7;
const ONLY_WHILE: usize = 8;
const FLOOR: usize = 9;
const LISTEN: usize = 10;

const CONTROLS: &[Control] = &[
    Control::linear("amount", "Amount", "%", 0.0, 100.0, 100.0, 1.0, "How far this track steps back where it covers the lead."),
    Control::linear("max_cut_db", "Maximum cut", "dB", 0.0, 18.0, 6.0, 0.1, "No range is ever lowered by more than this."),
    Control::linear("margin_db", "Clearance", "dB", -6.0, 18.0, 11.0, 0.1, "How far above this track the lead should stand in every range."),
    Control::log("lo_hz", "From", "Hz", 20.0, 20000.0, 80.0, 1.0, "Lowest frequency that may be cut."),
    Control::log("hi_hz", "To", "Hz", 20.0, 20000.0, 12500.0, 1.0, "Highest frequency that may be cut."),
    Control::log("attack_ms", "Attack", "ms", 1.0, 200.0, 20.0, 0.1, "How fast the cut comes."),
    Control::log("release_ms", "Release", "ms", 10.0, 2000.0, 120.0, 1.0, "How fast the cut goes away."),
    Control::choice("mode", "Cut shape", &["moving", "fixed"], 0, "Moving follows where the lead is covered; fixed lowers the whole chosen range while the lead sounds."),
    Control::switch("only_while_lead", "Only while the lead sounds", true, "With a fixed shape, off keeps the cut on all the time."),
    Control::linear("lead_floor_db", "Lead floor", "dB", -90.0, -20.0, -65.0, 1.0, "The lead counts as silent below this level."),
    Control::switch("listen", "Listen to the cuts", false, "Plays only what is being taken away."),
];

const METERS: &[&str] = &[
    "cut_db", "lead_db", "cut_63", "cut_80", "cut_100", "cut_125", "cut_160", "cut_200", "cut_250", "cut_315", "cut_400", "cut_500", "cut_630", "cut_800", "cut_1000", "cut_1250", "cut_1600", "cut_2000",
    "cut_2500", "cut_3150", "cut_4000", "cut_5000", "cut_6300", "cut_8000", "cut_10000", "cut_12500", "cut_16000",
];

/// Centre of band `k` in Hz.
pub fn centre(k: usize) -> f64 {
    63.0 * pow(2.0, k as f64 / 3.0)
}

/// Both channels at once: two 64-bit numbers, one vector instruction in the
/// core's WebAssembly build. Every operation is exact IEEE arithmetic, so the
/// vector and the plain build give the same bits.
#[cfg(target_arch = "wasm32")]
mod pair {
    use core::arch::wasm32::*;

    #[derive(Clone, Copy)]
    pub struct Pair(v128);

    impl Pair {
        #[inline(always)]
        pub fn new(l: f64, r: f64) -> Pair {
            Pair(f64x2(l, r))
        }
        #[inline(always)]
        pub fn both(self) -> [f64; 2] {
            [f64x2_extract_lane::<0>(self.0), f64x2_extract_lane::<1>(self.0)]
        }
        #[inline(always)]
        pub fn add(self, o: Pair) -> Pair {
            Pair(f64x2_add(self.0, o.0))
        }
        #[inline(always)]
        pub fn sub(self, o: Pair) -> Pair {
            Pair(f64x2_sub(self.0, o.0))
        }
        #[inline(always)]
        pub fn mul(self, o: Pair) -> Pair {
            Pair(f64x2_mul(self.0, o.0))
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod pair {
    #[derive(Clone, Copy)]
    pub struct Pair([f64; 2]);

    impl Pair {
        #[inline(always)]
        pub fn new(l: f64, r: f64) -> Pair {
            Pair([l, r])
        }
        #[inline(always)]
        pub fn both(self) -> [f64; 2] {
            self.0
        }
        #[inline(always)]
        pub fn add(self, o: Pair) -> Pair {
            Pair([self.0[0] + o.0[0], self.0[1] + o.0[1]])
        }
        #[inline(always)]
        pub fn sub(self, o: Pair) -> Pair {
            Pair([self.0[0] - o.0[0], self.0[1] - o.0[1]])
        }
        #[inline(always)]
        pub fn mul(self, o: Pair) -> Pair {
            Pair([self.0[0] * o.0[0], self.0[1] * o.0[1]])
        }
    }
}

use pair::Pair;

fn splat(x: f64) -> Pair {
    Pair::new(x, x)
}

fn flushed(x: Pair) -> Pair {
    let [l, r] = x.both();
    Pair::new(flush(l), flush(r))
}

/// The memory of one state-variable filter.
#[derive(Clone, Copy)]
struct State {
    ic1: Pair,
    ic2: Pair,
}

impl Default for State {
    fn default() -> State {
        State { ic1: splat(0.0), ic2: splat(0.0) }
    }
}

impl State {
    /// One sample; returns the band-pass value.
    #[inline(always)]
    fn tick(&mut self, a1: Pair, a2: Pair, a3: Pair, x: Pair) -> Pair {
        let v3 = x.sub(self.ic2);
        let v1 = a1.mul(self.ic1).add(a2.mul(v3));
        let v2 = self.ic2.add(a2.mul(self.ic1)).add(a3.mul(v3));
        self.ic1 = v1.add(v1).sub(self.ic1);
        self.ic2 = v2.add(v2).sub(self.ic2);
        v1
    }
    /// Silence ends in exact zero. Called on the grid, so block sizes don't matter.
    fn settle(&mut self) {
        self.ic1 = flushed(self.ic1);
        self.ic2 = flushed(self.ic2);
    }
}

fn coefficients(g: f64, k: f64) -> [f64; 3] {
    let a1 = 1.0 / (1.0 + g * (g + k));
    [a1, g * a1, g * g * a1]
}

/// A detector: band-pass sections and a smoothed power per channel. The lead
/// is heard through two sections; this track, where the only question is how
/// loud it is, through one.
#[derive(Clone, Copy)]
struct Detector<const N: usize> {
    states: [State; N],
    power: Pair,
}

impl<const N: usize> Default for Detector<N> {
    fn default() -> Detector<N> {
        Detector { states: [State::default(); N], power: splat(0.0) }
    }
}

/// Coefficients of one detector: the sections' and the smoothing.
#[derive(Clone, Copy)]
struct Ear {
    a: [Pair; 3],
    smooth: Pair,
}

impl<const N: usize> Detector<N> {
    #[inline(always)]
    fn tick(&mut self, ear: &Ear, x: Pair) {
        let k = splat(1.0 / Q);
        let mut v = x;
        for state in &mut self.states {
            v = state.tick(ear.a[0], ear.a[1], ear.a[2], v).mul(k);
        }
        self.power = self.power.add(ear.smooth.mul(v.mul(v).sub(self.power)));
    }
    /// Level in dBFS; a full-scale sine at the centre reads 0.
    fn db(&self) -> f64 {
        let [l, r] = self.power.both();
        0.5 * db_fast((l + r).max(1e-20))
    }
    fn settle(&mut self) {
        self.states.iter_mut().for_each(State::settle);
        self.power = flushed(self.power);
    }
}

/// Runs a row of detectors over the same samples, four side by side so the
/// processor can work on them at once.
fn listen<const N: usize>(detectors: &mut [Detector<N>], ears: &[Ear], x: &[Pair]) {
    let mut fours = detectors.chunks_exact_mut(4);
    let mut their = ears.chunks_exact(4);
    for (four, ears) in (&mut fours).zip(&mut their) {
        let mut d: [Detector<N>; 4] = [four[0], four[1], four[2], four[3]];
        let ears: [Ear; 4] = [ears[0], ears[1], ears[2], ears[3]];
        for &x in x {
            for j in 0..4 {
                d[j].tick(&ears[j], x);
            }
        }
        four.copy_from_slice(&d);
    }
    for (one, ear) in fours.into_remainder().iter_mut().zip(their.remainder()) {
        let mut d = *one;
        for &x in x {
            d.tick(ear, x);
        }
        *one = d;
    }
}

const TAPS: usize = 24;
const HELD: usize = 32;

/// Low-pass and keep every fourth sample.
#[derive(Clone, Copy)]
struct Decimator {
    held: [Pair; HELD],
    at: usize,
}

impl Default for Decimator {
    fn default() -> Decimator {
        Decimator { held: [splat(0.0); HELD], at: 0 }
    }
}

impl Decimator {
    /// Takes sample number `n` and gives one back for every fourth.
    #[inline(always)]
    fn tick(&mut self, taps: &[Pair; TAPS], n: i64, x: Pair) -> Option<Pair> {
        self.held[self.at % HELD] = x;
        self.at = self.at.wrapping_add(1);
        if n & 3 != 3 {
            return None;
        }
        // The low-pass is symmetric: each weight serves two samples.
        let held = |j: usize| self.held[self.at.wrapping_add(HELD - TAPS + j) % HELD];
        let mut sum = splat(0.0);
        for j in 0..TAPS / 2 {
            sum = sum.add(taps[j].mul(held(j).add(held(TAPS - 1 - j))));
        }
        Some(sum)
    }
}

/// A windowed-sinc low-pass at an eighth of the input rate, about 50 dB down
/// from three sixteenths of it.
fn decimation_taps() -> [Pair; TAPS] {
    let bessel = |x: f64| (1..20).fold((1.0, 1.0), |(sum, term): (f64, f64), k| {
        let term = term * (x / (2.0 * k as f64)) * (x / (2.0 * k as f64));
        (sum + term, term)
    }).0;
    const BETA: f64 = 4.5;
    let mut h = [0.0; TAPS];
    for (j, v) in h.iter_mut().enumerate() {
        let t = j as f64 - (TAPS as f64 - 1.0) / 2.0;
        let r = 2.0 * t / (TAPS as f64 - 1.0);
        *v = sin(PI * 0.25 * t) / (PI * t) * bessel(BETA * (1.0 - r * r).max(0.0).sqrt());
    }
    let sum: f64 = h.iter().sum();
    h.map(|v| splat(v / sum))
}

/// The bands of one lead.
#[derive(Clone, Copy)]
struct Lead {
    bands: [Detector<2>; BANDS],
    /// Names this exact memory: the same number means the same bits.
    id: u64,
}

impl Default for Lead {
    fn default() -> Lead {
        Lead { bands: [Detector::default(); BANDS], id: 0 }
    }
}

/// One step of one lead's analysis, kept for the other instances that hear it.
#[derive(Clone, Copy)]
struct Step {
    from: u64,
    frame: i64,
    len: usize,
    heard: [u32; CHUNK * 2],
    lead: Lead,
}

/// Room for eight blocks of sixteen different leads.
const STEPS: usize = 1024;

#[derive(Default)]
struct Shared {
    steps: Vec<Step>,
    next: usize,
    ids: u64,
}

thread_local! {
    static SHARED: RefCell<Shared> = RefCell::new(Shared::default());
}

/// Moves `lead` on by one piece, or takes the result from an instance that has
/// already done exactly that. The result is the same to the bit either way.
fn follow(lead: &mut Lead, ears: &[Ear], key: &[[f32; CHUNK]; 2], n: usize, frame: i64) {
    let mut heard = [0u32; CHUNK * 2];
    for i in 0..n {
        heard[i] = key[0][i].to_bits();
        heard[CHUNK + i] = key[1][i].to_bits();
    }
    SHARED.with(|shared| {
        let shared = &mut *shared.borrow_mut();
        // Newest first: the last instance to run is the most likely match.
        let held = shared.steps.len();
        for back in 1..=held {
            let step = &shared.steps[(shared.next + held - back) % held];
            if step.from == lead.id && step.frame == frame && step.len == n && step.heard == heard {
                *lead = step.lead;
                return;
            }
        }
        let from = lead.id;
        let mut x = [splat(0.0); CHUNK];
        for i in 0..n {
            x[i] = Pair::new(key[0][i] as f64, key[1][i] as f64);
        }
        listen(&mut lead.bands, ears, &x[..n]);
        // Silence ends in exact zero. On the grid, so block sizes don't matter.
        if (frame + n as i64).rem_euclid(HOP) == 0 {
            lead.bands.iter_mut().for_each(Detector::settle);
        }
        shared.ids += 1;
        lead.id = shared.ids;
        let step = Step { from, frame, len: n, heard, lead: *lead };
        if held < STEPS {
            shared.steps.push(step);
            shared.next = shared.steps.len() % STEPS;
        } else {
            shared.steps[shared.next] = step;
            shared.next = (shared.next + 1) % STEPS;
        }
    });
}

/// This track's bands, each at the rate it needs.
#[derive(Clone, Copy, Default)]
struct Own {
    bands: [Detector<1>; BANDS],
    quarter: Decimator,
    sixteenth: Decimator,
}

impl Own {
    /// Forgets the levels but keeps the decimators filled.
    fn rest(&mut self) {
        self.bands = [Detector::default(); BANDS];
    }

    fn follow(&mut self, ears: &[Ear], taps: &[Pair; TAPS], x: &[Pair], frame: i64, resting: bool) {
        let (mut mid, mut low) = ([splat(0.0); CHUNK], [splat(0.0); CHUNK]);
        let (mut mids, mut lows) = (0, 0);
        for (i, &x) in x.iter().enumerate() {
            let n = frame + i as i64;
            if let Some(y) = self.quarter.tick(taps, n, x) {
                mid[mids] = y;
                mids += 1;
                if let Some(z) = self.sixteenth.tick(taps, n >> 2, y) {
                    low[lows] = z;
                    lows += 1;
                }
            }
        }
        if resting {
            return;
        }
        listen(&mut self.bands[MID..], &ears[MID..], x);
        listen(&mut self.bands[LOW..MID], &ears[LOW..MID], &mid[..mids]);
        listen(&mut self.bands[..LOW], &ears[..LOW], &low[..lows]);
    }
}

/// One peaking filter: coefficients move evenly between two points of the grid.
#[derive(Clone, Copy)]
struct Bell {
    state: State,
    /// a1, a2, a3 and the gain of the band-pass path, both channels alike.
    now: [Pair; 4],
    goal: [Pair; 4],
    step: [Pair; 4],
    /// The gain it is moving to, in dB.
    gain: f64,
    idle: bool,
}

impl Bell {
    fn flat(tangent: f64) -> Bell {
        let flat = Bell::design(tangent, 0.0);
        Bell { state: State::default(), now: flat, goal: flat, step: [splat(0.0); 4], gain: 0.0, idle: true }
    }
    fn design(tangent: f64, gain_db: f64) -> [Pair; 4] {
        let a = gain_fast(gain_db * 0.5);
        let k = 1.0 / (Q * a);
        let [a1, a2, a3] = coefficients(tangent, k);
        [a1, a2, a3, k * (a * a - 1.0)].map(splat)
    }
    /// Aims at `gain` dB, to be reached one grid step from now.
    fn aim(&mut self, tangent: f64, gain: f64) {
        let gain = if gain.abs() < IDLE_DB { 0.0 } else { gain };
        let was = self.gain;
        self.now = self.goal;
        self.gain = gain;
        if gain == 0.0 && was == 0.0 {
            // Flat: not run, and it starts from nothing when it is needed again.
            self.idle = true;
            self.state = State::default();
            return;
        }
        self.idle = false;
        if gain != 0.0 && (gain - was).abs() < REDESIGN_DB {
            self.gain = was;
            self.step = [splat(0.0); 4];
            return;
        }
        self.goal = Bell::design(tangent, gain);
        for i in 0..4 {
            self.step[i] = self.goal[i].sub(self.now[i]).mul(splat(1.0 / HOP as f64));
        }
    }
    #[inline(always)]
    fn tick(&mut self, y: Pair) -> Pair {
        for j in 0..4 {
            self.now[j] = self.now[j].add(self.step[j]);
        }
        let [a1, a2, a3, m1] = self.now;
        let v = self.state.tick(a1, a2, a3, y);
        y.add(m1.mul(v))
    }
}

/// Runs the filters that do something, three in a row per sample so the
/// processor can overlap them.
fn filter(bells: &mut [Bell; FILTERS], y: &mut [Pair]) {
    let mut busy = [0usize; FILTERS];
    let mut count = 0;
    for (k, bell) in bells.iter().enumerate() {
        if !bell.idle {
            busy[count] = k;
            count += 1;
        }
    }
    let mut threes = busy[..count].chunks_exact(3);
    for three in &mut threes {
        let mut b = [bells[three[0]], bells[three[1]], bells[three[2]]];
        for y in y.iter_mut() {
            let mut v = *y;
            for bell in &mut b {
                v = bell.tick(v);
            }
            *y = v;
        }
        for j in 0..3 {
            bells[three[j]] = b[j];
        }
    }
    for &k in threes.remainder() {
        let mut bell = bells[k];
        for y in y.iter_mut() {
            *y = bell.tick(*y);
        }
        bells[k] = bell;
    }
}

/// What the filters and detectors need that never changes.
struct Fixed {
    tangent: [f64; FILTERS],
    /// Detectors at the full rate (the lead's) and at each band's own rate.
    full: [Ear; BANDS],
    own: [Ear; BANDS],
    taps: [Pair; TAPS],
    /// Filter gains from wanted band gains, solving for how the filters overlap.
    solve: [[f64; BANDS]; FILTERS],
}

/// Centre of filter `i`: two below the first band, then the bands.
fn filter_centre(i: usize) -> f64 {
    63.0 * pow(2.0, (i as f64 - COMP as f64) / 3.0)
}

/// Response in dB of a peaking filter at `hz`.
fn bell_db(centre: f64, gain_db: f64, hz: f64) -> f64 {
    // Analog prototype read at the frequency the bilinear transform maps to.
    let w = tan(PI * hz / RATE) / tan(PI * centre / RATE);
    let a = pow(10.0, gain_db / 40.0);
    let re = 1.0 - w * w;
    let (up, down) = (w * a / Q, w / (a * Q));
    10.0 * crate::math::log10((re * re + up * up) / (re * re + down * down))
}

/// Least squares over the filter centres and the points between them.
fn solve_matrix() -> [[f64; BANDS]; FILTERS] {
    const POINTS: usize = 2 * FILTERS - 1;
    const PROTOTYPE: f64 = -6.0;
    let at = |p: usize| filter_centre(0) * pow(2.0, p as f64 / 6.0);
    // How much filter j moves point p, per dB of its gain.
    let mut m = [[0.0; FILTERS]; POINTS];
    for (p, row) in m.iter_mut().enumerate() {
        for (j, x) in row.iter_mut().enumerate() {
            *x = bell_db(filter_centre(j), PROTOTYPE, at(p)) / PROTOTYPE;
        }
    }
    // Wanted gain at point p as a share of the band gains.
    let want = |p: usize, band: usize| -> f64 {
        let i = band + COMP;
        if p % 2 == 0 {
            if p / 2 == i { 1.0 } else { 0.0 }
        } else if p / 2 == i || p / 2 + 1 == i {
            0.5
        } else {
            0.0
        }
    };
    // (MᵀM + λI) X = Mᵀ W
    let mut a = [[0.0; FILTERS]; FILTERS];
    let mut b = [[0.0; BANDS]; FILTERS];
    for i in 0..FILTERS {
        for j in 0..FILTERS {
            a[i][j] = (0..POINTS).map(|p| m[p][i] * m[p][j]).sum::<f64>() + if i == j { 1e-3 } else { 0.0 };
        }
        for j in 0..BANDS {
            b[i][j] = (0..POINTS).map(|p| m[p][i] * want(p, j)).sum();
        }
    }
    for col in 0..FILTERS {
        let pivot = a[col][col];
        for j in 0..FILTERS {
            a[col][j] /= pivot;
        }
        for j in 0..BANDS {
            b[col][j] /= pivot;
        }
        for row in 0..FILTERS {
            if row != col {
                let f = a[row][col];
                for j in 0..FILTERS {
                    a[row][j] -= f * a[col][j];
                }
                for j in 0..BANDS {
                    b[row][j] -= f * b[col][j];
                }
            }
        }
    }
    b
}

/// A detector for band `k` fed at `rate` samples per second.
fn ear(k: usize, rate: f64) -> Ear {
    let tangent = tan(PI * centre(k) / rate);
    let smooth = 1.0 - exp(-1.0 / ((2.0 / centre(k)).max(0.005) * rate));
    Ear { a: coefficients(tangent, 1.0 / Q).map(splat), smooth: splat(smooth) }
}

impl Fixed {
    fn new() -> Fixed {
        let mut tangent = [0.0; FILTERS];
        for (i, t) in tangent.iter_mut().enumerate() {
            *t = tan(PI * filter_centre(i) / RATE);
        }
        let full = std::array::from_fn(|k| ear(k, RATE));
        let own = std::array::from_fn(|k| ear(k, RATE / if k < LOW { 16.0 } else if k < MID { 4.0 } else { 1.0 }));
        Fixed { tangent, full, own, taps: decimation_taps(), solve: solve_matrix() }
    }
}

#[derive(Clone, Copy)]
struct Settings {
    amount: f64,
    max_cut: f64,
    margin: f64,
    attack: f64,
    release: f64,
    fixed: bool,
    only_while: bool,
    floor: f64,
    /// How much of each band lies in the chosen range.
    range: [f64; BANDS],
}

struct Room {
    fixed: Box<Fixed>,
    set: Settings,
    lead: Lead,
    own: Own,
    bells: [Bell; FILTERS],
    /// Smoothed cut per band in dB, zero or more.
    cut: [f64; BANDS],
    hold: f64,
    lead_db: f64,
    listen: f64,
    listen_goal: f64,
    started: bool,
    /// Where the lead sounded in the last grid steps.
    seen: [[f64; BANDS]; HOLD_HOPS],
    seen_at: usize,
    /// The lead is silent and nothing is cut.
    resting: bool,
}

/// The most each band may be cut without reaching a range the lead doesn't
/// cover: `covered` is 0 to 1 per band.
fn allowed(covered: &[f64; BANDS]) -> [f64; BANDS] {
    const OPEN: f64 = 40.0;
    let mut most = [0.0; BANDS];
    let mut reach = f64::INFINITY;
    for k in 0..BANDS {
        reach = (EDGE_DB - SLOPE_DB + OPEN * covered[k]).min(reach + SLOPE_DB);
        most[k] = reach;
    }
    let mut reach = f64::INFINITY;
    for k in (0..BANDS).rev() {
        reach = (EDGE_DB - SLOPE_DB + OPEN * covered[k]).min(reach + SLOPE_DB);
        most[k] = most[k].min(reach).max(0.0);
    }
    most
}

fn knee(x: f64) -> f64 {
    if x <= -KNEE / 2.0 {
        0.0
    } else if x >= KNEE / 2.0 {
        x
    } else {
        (x + KNEE / 2.0) * (x + KNEE / 2.0) / (2.0 * KNEE)
    }
}

impl Room {
    /// Where the lead is sounding: 0 to 1 per band.
    fn presence(&mut self) -> ([f64; BANDS], [f64; BANDS]) {
        let mut level = [0.0; BANDS];
        for k in 0..BANDS {
            level[k] = self.lead.bands[k].db();
        }
        let top = level.iter().copied().fold(-200.0, f64::max);
        self.hold = top.max(self.hold - HOLD_FALL * HOP as f64 / RATE);
        self.lead_db = top;
        let threshold = (self.hold - LEAD_RANGE).max(self.set.floor);
        let mut present = [0.0; BANDS];
        for k in 0..BANDS {
            let loud = ((level[k] - threshold) / 6.0 + 0.5).clamp(0.0, 1.0);
            if loud == 0.0 {
                continue;
            }
            // A band that only hears its louder neighbour is not the lead's.
            let mut leak = -200.0f64;
            for (d, down) in LEAK.iter().enumerate() {
                if k > d {
                    leak = leak.max(level[k - d - 1] - down);
                }
                if k + d + 1 < BANDS {
                    leak = leak.max(level[k + d + 1] - down);
                }
            }
            present[k] = loud * ((level[k] - leak - 3.0) / 3.0).clamp(0.0, 1.0);
        }
        (level, present)
    }

    /// The cut every band should have now, with this track's fader at `fader_db`.
    /// Also says whether the lead sounds in any band.
    fn targets(&mut self, fader_db: f64) -> ([f64; BANDS], bool) {
        let set = self.set;
        let (level, present) = self.presence();
        let heard = present.iter().any(|&p| p > 0.0);
        let mut target = [0.0; BANDS];
        if set.fixed {
            let sounding = if set.only_while { (0..BANDS).filter(|&k| set.range[k] > 0.0).map(|k| present[k]).fold(0.0, f64::max) } else { 1.0 };
            for k in 0..BANDS {
                target[k] = set.max_cut * set.amount * set.range[k] * sounding;
            }
            // A fixed shape needs no reading of this track.
            return (target, false);
        }
        // The lowest lead level, seen from each band through the spread of masking.
        let mut need = [f64::INFINITY; BANDS];
        let mut reach = f64::INFINITY;
        for k in (0..BANDS).rev() {
            let heard = if present[k] > 0.0 { level[k] + (1.0 - present[k]) * 12.0 } else { f64::INFINITY };
            reach = heard.min(reach + SPREAD_UP);
            need[k] = reach;
        }
        let mut reach = f64::INFINITY;
        for k in 0..BANDS {
            let heard = if present[k] > 0.0 { level[k] + (1.0 - present[k]) * 12.0 } else { f64::INFINITY };
            reach = heard.min(reach + SPREAD_DOWN);
            need[k] = need[k].min(reach);
        }
        self.seen[self.seen_at % HOLD_HOPS] = present;
        self.seen_at += 1;
        let mut covered = [0.0; BANDS];
        for k in 0..BANDS {
            let held = self.seen.iter().map(|s| s[k]).fold(1.0, f64::min);
            covered[k] = held.min(set.range[k]);
        }
        let most = allowed(&covered);
        for k in 0..BANDS {
            if most[k] <= 0.0 || need[k] == f64::INFINITY {
                continue;
            }
            let own = self.own.bands[k].db();
            if own <= OWN_FLOOR {
                continue;
            }
            let excess = own + fader_db + set.margin - need[k];
            target[k] = knee(excess).min(set.max_cut).min(most[k]) * set.amount * set.range[k];
        }
        (target, heard)
    }

    /// Moves the cuts towards their targets and aims the filters for the next
    /// piece of the grid.
    fn aim(&mut self, fader_db: f64) {
        self.own.bands.iter_mut().for_each(Detector::settle);
        self.bells.iter_mut().for_each(|b| b.state.settle());
        let (target, heard) = self.targets(fader_db);
        let resting = !heard && self.cut.iter().all(|&c| c == 0.0);
        if resting && !self.resting {
            self.own.rest();
        }
        self.resting = resting;
        for k in 0..BANDS {
            let c = if target[k] > self.cut[k] { self.set.attack } else { self.set.release };
            let v = self.cut[k] + c * (target[k] - self.cut[k]);
            self.cut[k] = if v < 1e-3 { 0.0 } else { v };
        }
        let mut gain = [0.0; FILTERS];
        for j in 0..BANDS {
            let cut = self.cut[j];
            if cut > 0.0 {
                for i in 0..FILTERS {
                    gain[i] -= self.fixed.solve[i][j] * cut;
                }
            }
        }
        for i in 0..FILTERS {
            self.bells[i].aim(self.fixed.tangent[i], gain[i].clamp(-30.0, 6.0));
        }
    }
}

impl Tool for Room {
    fn reset(&mut self) {
        self.lead = Lead::default();
        self.own = Own::default();
        for i in 0..FILTERS {
            self.bells[i] = Bell::flat(self.fixed.tangent[i]);
        }
        self.cut = [0.0; BANDS];
        self.hold = -200.0;
        self.lead_db = -200.0;
        self.listen = self.listen_goal;
        self.started = false;
        self.resting = true;
        self.seen = [[0.0; BANDS]; HOLD_HOPS];
        self.seen_at = 0;
    }

    fn update(&mut self, p: &Params) {
        let (lo, hi) = (p.get(LO), p.get(HI));
        let mut range = [0.0; BANDS];
        for k in 0..BANDS {
            // Full inside the chosen range, gone a third of an octave outside.
            let f = centre(k);
            let below = (3.0 * crate::math::log10(f / lo) / crate::math::log10(2.0) + 1.0).clamp(0.0, 1.0);
            let above = (3.0 * crate::math::log10(hi / f) / crate::math::log10(2.0) + 1.0).clamp(0.0, 1.0);
            range[k] = below * above;
        }
        let per_hop = RATE / HOP as f64;
        self.set = Settings {
            amount: p.get(AMOUNT) / 100.0,
            max_cut: p.get(MAX_CUT),
            margin: p.get(MARGIN),
            attack: time_coef(p.get(ATTACK), per_hop),
            release: time_coef(p.get(RELEASE), per_hop),
            fixed: p.get(MODE) >= 0.5,
            only_while: p.get(ONLY_WHILE) >= 0.5,
            floor: p.get(FLOOR),
            range,
        };
        self.listen_goal = if p.get(LISTEN) >= 0.5 { 1.0 } else { 0.0 };
    }

    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let mut key = [[0.0f32; CHUNK]; 2];
        // With nothing connected the lead is silence, so nothing is cut.
        if let Some((l, r)) = io.key() {
            key[0][..n].copy_from_slice(l);
            key[1][..n].copy_from_slice(r);
        }
        if !self.started {
            self.listen = self.listen_goal;
            self.started = true;
        }
        // A piece never crosses a point of the grid: the core cuts there.
        if io.frame.rem_euclid(HOP) == 0 {
            self.aim(io.own_gain_db);
        }
        follow(&mut self.lead, &self.fixed.full, &key, n, io.frame);
        let mut dry = [splat(0.0); CHUNK];
        for i in 0..n {
            dry[i] = Pair::new(io.left[i] as f64, io.right[i] as f64);
        }
        self.own.follow(&self.fixed.own, &self.fixed.taps, &dry[..n], io.frame, self.resting);
        let mut y = dry;
        filter(&mut self.bells, &mut y[..n]);
        for i in 0..n {
            if self.listen != self.listen_goal {
                self.listen = if self.listen < self.listen_goal { (self.listen + FADE).min(1.0) } else { (self.listen - FADE).max(0.0) };
            }
            let [mut l, mut r] = y[i].both();
            if self.listen > 0.0 {
                let [dl, dr] = dry[i].both();
                l += self.listen * (dl - l - l);
                r += self.listen * (dr - r - r);
            }
            io.left[i] = l as f32;
            io.right[i] = r as f32;
        }
        io.meters[0] = self.cut.iter().copied().fold(0.0, f64::max) as f32;
        io.meters[1] = self.lead_db.max(-200.0) as f32;
        for k in 0..BANDS {
            io.meters[2 + k] = self.cut[k] as f32;
        }
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let fixed = Box::new(Fixed::new());
    // The room for the shared lead analysis is taken here, not while playing.
    SHARED.with(|s| s.borrow_mut().steps.reserve(STEPS));
    let mut room = Room {
        fixed,
        set: Settings { amount: 1.0, max_cut: 6.0, margin: 11.0, attack: 1.0, release: 1.0, fixed: false, only_while: true, floor: -65.0, range: [1.0; BANDS] },
        lead: Lead::default(),
        own: Own::default(),
        bells: [Bell::flat(0.0); FILTERS],
        cut: [0.0; BANDS],
        hold: -200.0,
        lead_db: -200.0,
        listen: 0.0,
        listen_goal: 0.0,
        started: false,
        resting: true,
        seen: [[0.0; BANDS]; HOLD_HOPS],
        seen_at: 0,
    };
    room.update(params);
    room.reset();
    Box::new(room)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:room",
    version: 1,
    label: "Make room",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: METERS,
    auto: Auto::NONE,
    make,
}];

#[cfg(test)]
mod tests {
    use super::*;

    use crate::graph::BLOCK;
    use crate::testkit::*;

    const N: usize = 48000;

    type Gains = [f64; BANDS];
    type Set = [f64; FILTERS];

    /// What the whole row of filters does at `hz`, in dB.
    fn response(gains: &Set, hz: f64) -> f64 {
        (0..FILTERS).map(|i| bell_db(filter_centre(i), gains[i], hz)).sum()
    }

    fn solved(solve: &[[f64; BANDS]; FILTERS], want: &Gains) -> Set {
        std::array::from_fn(|i| -(0..BANDS).map(|j| solve[i][j] * want[j]).sum::<f64>())
    }

    /// Third octaves from `hz` to the centre of band `k`.
    fn away(hz: f64, k: usize) -> f64 {
        (3.0 * crate::math::log10(hz / centre(k)) / crate::math::log10(2.0)).abs()
    }

    fn sweep() -> impl Iterator<Item = f64> {
        (0..700).map(|s| 30.0 * pow(22000.0 / 30.0, s as f64 / 699.0))
    }

    /// The filters give the wanted cuts and never boost.
    fn check(design: &dyn Fn(&Gains) -> Set) -> Result<(), String> {
        let mut block = [0.0; BANDS];
        block[8..=14].fill(12.0);
        let gains = design(&block);
        for hz in sweep() {
            if response(&gains, hz) > 0.2 {
                return Err(format!("{:.2} dB louder at {hz:.0} Hz", response(&gains, hz)));
            }
        }
        for k in 9..=13 {
            if (response(&gains, centre(k)) + 12.0).abs() > 1.5 {
                return Err(format!("{:.2} dB at {:.0} Hz, wanted -12", response(&gains, centre(k)), centre(k)));
            }
        }
        Ok(())
    }

    #[test]
    fn the_solved_filters_give_the_wanted_cuts() {
        let solve = solve_matrix();
        check(&|want| solved(&solve, want)).unwrap();
        // One filter per band without solving their overlap cuts far too much.
        let unsolved = |want: &Gains| std::array::from_fn(|i| if i < COMP { 0.0 } else { -want[i - COMP] });
        assert!(check(&unsolved).is_err());
    }

    /// Which third octaves the lead covers: every single block and pair of
    /// blocks with a gap, and random ones. The two end bands are left out, as
    /// the range a cut may use does by default.
    fn covers() -> Vec<[bool; BANDS]> {
        let mut all = Vec::new();
        let span = |p: &mut [bool; BANDS], a: usize, w: usize| (a..(a + w).min(BANDS)).for_each(|k| p[k] = true);
        for a in 0..BANDS {
            for w in [1, 2, 3, 4, 5, 7, 12, 25] {
                let mut p = [false; BANDS];
                span(&mut p, a, w);
                all.push(p);
                for gap in [1, 2, 3] {
                    let mut pair = [false; BANDS];
                    span(&mut pair, a, w);
                    if a + w + gap < BANDS {
                        span(&mut pair, a + w + gap, w);
                        all.push(pair);
                    }
                }
            }
        }
        let mut z = 2463534242u32;
        for _ in 0..300 {
            let share = 20 + (z % 70);
            all.push(std::array::from_fn(|_| {
                z ^= z << 13;
                z ^= z >> 17;
                z ^= z << 5;
                z % 100 < share
            }));
        }
        for p in all.iter_mut() {
            p[0] = false;
            p[BANDS - 1] = false;
        }
        all
    }

    /// The largest change in any third octave the lead does not cover, when
    /// every covered band asks for `most_db` and `shape` has its say.
    fn leak(most_db: f64, shape: &dyn Fn(&Gains) -> Gains) -> (f64, f64) {
        let solve = solve_matrix();
        let mut worst = (0.0f64, 0.0);
        for p in covers() {
            let covered: Gains = std::array::from_fn(|k| if p[k] { 1.0 } else { 0.0 });
            let most = shape(&covered);
            let want: Gains = std::array::from_fn(|k| if p[k] { most_db.min(most[k]) } else { 0.0 });
            let gains = solved(&solve, &want);
            for hz in sweep() {
                if (0..BANDS).all(|k| !p[k] || away(hz, k) >= 0.999) {
                    let got = response(&gains, hz).abs();
                    if got > worst.0 {
                        worst = (got, hz);
                    }
                }
            }
        }
        worst
    }

    #[test]
    fn ranges_the_lead_does_not_cover_stay_within_a_fifth_of_a_decibel() {
        for most_db in [6.0, 12.0, 18.0] {
            let (db, hz) = leak(most_db, &allowed);
            assert!(db <= 0.2, "maximum cut {most_db}: {db:.3} dB at {hz:.0} Hz");
            // Letting every covered band take the whole cut reaches the neighbours.
            assert!(leak(most_db, &|_| [f64::INFINITY; BANDS]).0 > 0.2, "maximum cut {most_db}");
        }
    }

    /// Track T gives way to the lead K, heard after its fader.
    fn song(params: &str, stage: &str, automation: &str, faders: [f64; 2]) -> String {
        format!(
            r#"{{"bpm":120,"tracks":{{"T":{{"gain_db":{},{automation}"fx":[{{"fx":"paw:room","id":"x","params":{params},"key":{{"track":"K","tap":"fader"}}{stage}}}]}},"K":{{"gain_db":{}}}}}}}"#,
            faders[0], faders[1]
        )
    }

    /// The giving track and a lead that enters after a quarter of a second.
    fn material() -> (Stereo, Stereo) {
        let mut lead = noise(N, 5, -18.0);
        for c in lead.iter_mut() {
            c[..N / 4].fill(0.0);
        }
        (noise(N, 6, -14.0), lead)
    }

    fn played(song: &str, x: &Stereo, lead: &Stereo) -> Stereo {
        render(song, &[("T", x), ("K", lead)], N, Options::default()).unwrap().post("T").clone()
    }

    fn output(params: &str, stage: &str) -> Stereo {
        let (x, lead) = material();
        played(&song(params, stage, "", [0.0, 0.0]), &x, &lead)
    }

    #[test]
    fn bypass_and_neutral_settings_leave_the_sound_alone() {
        let (x, _) = material();
        let kept = |y: &Stereo| max_difference(y, &x).0 <= 1e-6;
        assert_eq!(max_difference(&output("{}", r#","bypass":true"#), &x).0, 0.0);
        assert!(kept(&output(r#"{"amount":0}"#, "")));
        assert!(kept(&output(r#"{"max_cut_db":0}"#, "")));
        // The checks fail on a tool that is cutting, even by very little.
        assert!(!kept(&output("{}", "")));
        assert!(!kept(&output(r#"{"max_cut_db":0.1}"#, "")));
    }

    #[test]
    fn an_impulse_is_not_moved_while_the_tool_cuts() {
        let (_, lead) = material();
        let click = stereo(N, |i| if i == 30000 { (0.5, 0.5) } else { (0.0, 0.0) });
        let arrived = |y: &Stereo| (0..N).max_by(|&a, &b| y[0][a].abs().total_cmp(&y[0][b].abs())).unwrap();
        let run = render(&song("{}", "", "", [0.0, 0.0]), &[("T", &click), ("K", &lead)], N, Options::default()).unwrap();
        assert_eq!((run.latency, run.stem_latency), (0, 0));
        assert_eq!(arrived(run.post("T")), 30000);
        // The same reading catches a delay of one sample.
        let late = stereo(N, |i| if i == 0 { (0.0, 0.0) } else { (run.post("T")[0][i - 1], run.post("T")[1][i - 1]) });
        assert_eq!(arrived(&late), 30001);
    }

    /// The tool alone, handed the song in pieces that end where `cut` says.
    fn in_pieces(cut: &dyn Fn(usize) -> usize, forget: bool) -> Vec<f32> {
        let params = Params::new(CONTROLS.iter().map(|c| c.default).collect(), Vec::new());
        let (x, lead) = material();
        let mut tool = make(&params);
        let mut auto = crate::auto::AutoBus::default();
        let mut meters = [0.0f32; 27];
        let mut out = x.clone();
        let mut at = 0;
        while at < N {
            // The core never hands over a piece that crosses the grid.
            let n = cut(at).min(CHUNK - at % CHUNK).min(N - at);
            let mut key = [0.0f32; CHUNK * 2];
            key[..n].copy_from_slice(&lead[0][at..at + n]);
            key[CHUNK..CHUNK + n].copy_from_slice(&lead[1][at..at + n]);
            let keys = [Some(key)];
            let [left, right] = &mut out;
            let frame = if forget { 0 } else { at as i64 };
            tool.process(&mut Io { left: &mut left[at..at + n], right: &mut right[at..at + n], params: &params, keys: &keys, meters: &mut meters, auto: &mut auto, frame, quarter: 24000.0, own_gain_db: 0.0 });
            at += n;
        }
        out[0].clone()
    }

    #[test]
    fn the_sound_does_not_depend_on_how_it_is_cut_into_pieces() {
        let whole = in_pieces(&|_| CHUNK, false);
        assert_eq!(in_pieces(&|at| 1 + at * 7 % 13, false), whole);
        // A tool that acts once per call, here by forgetting the position, differs.
        assert_ne!(in_pieces(&|at| 1 + at * 7 % 13, true), whole);
    }

    #[test]
    fn moving_a_control_in_50_ms_adds_no_step() {
        let tone = sine(N, 220.0, -6.0);
        let lead = noise(N, 8, -8.0);
        let step = |y: &Stereo| y[0][4800..].windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0f32, f32::max);
        for (control, from, to) in [("max_cut_db", 0.0, 18.0), ("amount", 0.0, 100.0), ("margin_db", -6.0, 18.0), ("listen", 0.0, 1.0), ("mode", 0.0, 1.0), ("lo_hz", 2000.0, 80.0), ("hi_hz", 100.0, 12500.0)] {
            let lane = |a: f64, b: f64| format!(r#""automation":{{"fx":[{{"tool":"x","param":"{control}","points":[[0.25,{a}],[0.275,{b}]]}}]}},"#);
            let run = |a, b| played(&song(r#"{"max_cut_db":12}"#, "", &lane(a, b), [0.0, 0.0]), &tone, &lead);
            let (moving, low, high) = (run(from, to), run(from, from), run(to, to));
            let allowed = step(&low).max(step(&high)) + 0.001;
            assert!(step(&moving) <= allowed, "{control}: a step of {}, the sound itself needs {allowed}", step(&moving));
            // Switching from one to the other without smoothing is a step this reading sees.
            let jump = (24000..24200).map(|at| (high[0][at] - low[0][at - 1]).abs()).fold(0.0f32, f32::max);
            assert!(jump > allowed, "{control}: the reading can't see a switch");
        }
    }

    /// Three tracks behind one lead get what each would get alone, and the lead
    /// is analysed once for all of them.
    #[test]
    fn tracks_share_one_analysis_of_their_lead() {
        let (x, _) = material();
        let lead = noise(N, 21, -18.0);
        let alone = played(&song("{}", "", "", [0.0, 0.0]), &x, &lead);
        let three = r#"{"bpm":120,"tracks":{"A":{"fx":[ROOM]},"B":{"fx":[ROOM]},"C":{"fx":[ROOM]},"K":{}}}"#
            .replace("ROOM", r#"{"fx":"paw:room","id":"x","params":{},"key":{"track":"K","tap":"fader"}}"#);
        let other = noise(N, 22, -18.0);
        let analysed = || SHARED.with(|s| s.borrow().ids);
        let before = analysed();
        let run = render(&three, &[("A", &x), ("B", &x), ("C", &x), ("K", &other)], N, Options::default()).unwrap();
        let steps = analysed() - before;
        let pieces = (N / CHUNK) as u64;
        assert!(steps <= pieces + pieces / 4, "{steps} steps for {pieces} pieces");
        let single = played(&song("{}", "", "", [0.0, 0.0]), &x, &other);
        for name in ["A", "B", "C"] {
            assert_eq!(max_difference(run.post(name), &single).0, 0.0);
        }
        // Another lead gives another sound, so the comparison can fail.
        assert!(max_difference(&single, &alone).0 > 0.0);
    }

    #[test]
    fn playing_allocates_nothing() {
        let mut graph = build(&song("{}", "", "", [0.0, 0.0])).unwrap();
        let (x, lead) = material();
        let before = crate::graph_tests::allocations();
        for block in 0..N / BLOCK {
            for k in 0..graph.ext.len() {
                let from = if graph.inputs[k].name == "K" { &lead } else { &x };
                for c in 0..2 {
                    graph.ext[k][c * BLOCK..(c + 1) * BLOCK].copy_from_slice(&from[c][block * BLOCK..(block + 1) * BLOCK]);
                }
            }
            graph.run();
        }
        assert_eq!(crate::graph_tests::allocations(), before);
        // The counter sees an allocation when there is one.
        std::hint::black_box(vec![0u8; 1]);
        assert!(crate::graph_tests::allocations() > before);
    }

    /// Fixed settings on fixed material, one number per version of the tool.
    #[test]
    fn version_1_keeps_its_sound() {
        let hash = |y: &Stereo| y.iter().flatten().fold(0xcbf29ce484222325u64, |h, v| (h ^ v.to_bits() as u64).wrapping_mul(0x100000001b3));
        assert_eq!(DEFS[0].version, 1);
        assert_eq!(hash(&output("{}", "")), 973680922390762947);
        assert_ne!(hash(&output(r#"{"max_cut_db":5.9}"#, "")), 973680922390762947);
    }
}
