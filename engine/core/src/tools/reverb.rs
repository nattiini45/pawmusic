//! `paw:reverb`: Room, Hall, Plate and Chamber.
//!
//! Early reflections come from image sources of a box room (Allen and Berkley,
//! "Image method for efficiently simulating small-room acoustics", JASA 1979).
//! The tail is a feedback delay network with a Hadamard matrix (Stautner and
//! Puckette, "Designing multi-channel reverberators", 1982) whose lines carry
//! shelving filters that set the decay per range (Jot and Chaigne, "Digital
//! delay networks for designing artificial reverberators", AES 1991). Input
//! diffusion uses series all-passes (Schroeder 1962; Dattorro, "Effect design,
//! part 1", JAES 1997), and lines move with all-pass interpolation (Dattorro,
//! part 2). Shelf coefficients are from the Audio EQ Cookbook (Bristow-Johnson).

use super::drive::over::{Lane, F2};
use crate::math::{cos, db_to_lin, flush, gain_fast, pow, round, sin, sqrt, time_coef, PI};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE, EARLIER};
use crate::tools::drive::over::interpolate;

#[path = "space.rs"]
pub mod space;
#[path = "spread.rs"]
mod spread;

use spread::{Spread, STEPS};
use space::{with_duck_controls, Duck, Head, Line, OnePole, Tilt, NOTE_QUARTERS};

const SPACE: usize = 0;
const TUNING: usize = 1;
const SIZE: usize = 2;
const AMOUNT: usize = 3;
const DRY: usize = 4;
const DECAY: usize = 5;
const LOW_DECAY: usize = 6;
const HIGH_DECAY: usize = 7;
const LOW_HZ: usize = 8;
const HIGH_HZ: usize = 9;
const DAMPING: usize = 10;
const PRE_SYNC: usize = 11;
const PRE_MS: usize = 12;
const BALANCE: usize = 13;
const DENSITY: usize = 14;
const DIFFUSION: usize = 15;
const MOD_RATE: usize = 16;
const MOD_DEPTH: usize = 17;
const WIDTH: usize = 18;
const IN_LO: usize = 19;
const IN_HI: usize = 20;
const OUT_LO: usize = 21;
const OUT_HI: usize = 22;
const OUT_TILT: usize = 23;
const FREEZE: usize = 24;
const GATE: usize = 25;
const GATE_THRESHOLD: usize = 26;
const GATE_HOLD: usize = 27;
const GATE_RELEASE: usize = 28;
const SPACE_B: usize = 29;
const BLEND: usize = 30;
const DUCK: usize = 31;

const SPACES: &[&str] = &["room", "hall", "plate", "chamber"];
const SECOND: &[&str] = &["none", "room", "hall", "plate", "chamber"];
const PRE_NOTES: &[&str] = &["off", "1/64", "1/32t", "1/64d", "1/32", "1/16t", "1/32d", "1/16", "1/8t", "1/16d", "1/8", "1/4t", "1/8d", "1/4"];

const CONTROLS: &[Control] = with_duck_controls![
    Control::choice("space", "Space", SPACES, 0, "The kind of room or plate.").structural(),
    Control::choice("tuning", "Tuning", &["one", "two", "three"], 0, "Which of three tunings of the space plays; the first is the plainest.").structural()
        .named(&["Plain", "Soft", "Open"])
        .heard_as(&["The most neutral echoes.", "Another pattern of echoes, a little darker at first.", "Another pattern of echoes, a little brighter at first."]),
    Control::linear("size", "Size", "", 0.0, 1.0, 0.5, 0.01, "Makes the space smaller or larger.").structural(),
    Control::linear("amount_db", "Amount", "dB", -60.0, 12.0, -14.0, 0.1, "Level of the reverb; -60 is silent."),
    Control::switch("dry", "Keep dry", true, "Passes the untouched sound too; turn off on a return."),
    Control::linear("decay_s", "Decay", "s", 0.0, 20.0, 0.0, 0.01, "Time for the middle range to fall by 60 dB; 0 uses the space's own."),
    Control::linear("low_decay", "Low decay", "x", 0.25, 3.0, 1.15, 0.01, "Decay of the lows, as a multiple of Decay."),
    Control::linear("high_decay", "High decay", "x", 0.1, 1.5, 0.65, 0.01, "Decay of the highs, as a multiple of Decay."),
    Control::log("low_hz", "Low range to", "Hz", 80.0, 1000.0, 300.0, 1.0, "Where the lows end."),
    Control::log("high_hz", "High range from", "Hz", 1000.0, 16000.0, 4000.0, 1.0, "Where the highs begin."),
    Control::linear("damping", "Damping", "", 0.0, 1.0, 0.3, 0.01, "Makes the very top fade sooner, as air does."),
    Control::choice("predelay_sync", "Pre-delay note", PRE_NOTES, 0, "Pre-delay as a note value of the song; off uses Pre-delay."),
    Control::linear("predelay_ms", "Pre-delay", "ms", 0.0, 250.0, 10.0, 0.1, "Gap before the reverb starts."),
    Control::linear("early_late", "Early / late", "", 0.0, 1.0, 0.5, 0.01, "0 is early reflections only, 1 the tail only."),
    Control::linear("density", "Density", "", 0.0, 1.0, 0.7, 0.01, "How many later reflections fill the early part."),
    Control::linear("diffusion", "Diffusion", "", 0.0, 1.0, 0.7, 0.01, "Smears sharp hits into a smooth wash."),
    Control::log("mod_rate_hz", "Movement rate", "Hz", 0.05, 5.0, 0.8, 0.01, "How fast the tail moves."),
    Control::linear("mod_depth", "Movement", "", 0.0, 1.0, 0.3, 0.01, "Slow movement in the tail that stops it ringing."),
    Control::linear("width", "Width", "", 0.0, 2.0, 1.0, 0.01, "Stereo width of the reverb; 0 is mono."),
    Control::log("in_lo_hz", "Input low cut", "Hz", 20.0, 1000.0, 20.0, 1.0, "Removes lows before the reverb; 20 is off."),
    Control::log("in_hi_hz", "Input high cut", "Hz", 1000.0, 20000.0, 20000.0, 1.0, "Removes highs before the reverb; 20000 is off."),
    Control::log("out_lo_hz", "Low cut", "Hz", 20.0, 2000.0, 20.0, 1.0, "Removes lows from the reverb; 20 is off."),
    Control::log("out_hi_hz", "High cut", "Hz", 1000.0, 20000.0, 20000.0, 1.0, "Removes highs from the reverb; 20000 is off."),
    Control::linear("out_tilt_db", "Tone", "dB", -12.0, 12.0, 0.0, 0.1, "Tilts the reverb darker or brighter."),
    Control::switch("freeze", "Freeze", false, "Holds the tail without end and takes nothing new in."),
    Control::switch("gate", "Gate", false, "Cuts the tail off a set time after the sound stops."),
    Control::linear("gate_threshold_db", "Gate threshold", "dB", -60.0, 0.0, -30.0, 0.1, "Level of the dry sound or key that opens the gate."),
    Control::log("gate_hold_ms", "Gate hold", "ms", 1.0, 1000.0, 150.0, 1.0, "How long the gate stays open after the level falls."),
    Control::log("gate_release_ms", "Gate release", "ms", 1.0, 1000.0, 40.0, 1.0, "How fast the gate closes."),
    Control::choice("space_b", "Second space", SECOND, 0, "A second space that Blend moves towards.").structural(),
    Control::linear("blend", "Blend", "", 0.0, 1.0, 0.0, 0.01, "Mixes from the space to the second one."),
];

const LINES: usize = 16;
const TAPS: usize = 64;
const DIFFUSERS: usize = 4;
/// Longest pre-delay and early part together.
const PRE_LINE: usize = 1 << 17;
const LINE_SIZE: usize = 1 << 14;
/// Grid on which the movement is computed.
const GRID: i64 = 16;
/// After this long with nothing coming in and nothing coming out, every stored
/// sample is nothing and the spaces rest until sound returns.
const SLEEP: u64 = 4 * RATE as u64;
/// A tail under this is over.
const HUSH: f64 = 1e-18;

/// The shape of one space at size 0.5.
#[derive(Clone, Copy)]
struct Shape {
    /// Box in metres; zero for a plate.
    room: [f64; 3],
    reflect: f64,
    natural_s: f64,
    /// Shortest and longest line of the tail in milliseconds.
    lines_ms: (f64, f64),
    diffuse: f64,
    movement: f64,
}

const SHAPES: [Shape; 4] = [
    Shape { room: [4.3, 5.7, 2.9], reflect: 0.80, natural_s: 0.6, lines_ms: (21.0, 71.0), diffuse: 0.85, movement: 0.6 },
    Shape { room: [21.0, 33.0, 13.0], reflect: 0.85, natural_s: 2.4, lines_ms: (37.0, 113.0), diffuse: 0.9, movement: 1.0 },
    Shape { room: [0.0; 3], reflect: 0.0, natural_s: 1.8, lines_ms: (27.0, 83.0), diffuse: 1.0, movement: 0.7 },
    Shape { room: [6.1, 8.3, 4.1], reflect: 0.88, natural_s: 1.3, lines_ms: (31.0, 97.0), diffuse: 1.0, movement: 0.8 },
];

/// How version 2's tail is built, by its `tail` control.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Style {
    /// The lines stand still and the mixer between them turns: no pitch drift.
    Still,
    /// The lines move as in version 1, read with a windowed sinc.
    Moving,
    /// As moving, without the spread sound at the very start.
    SoftStart,
}

/// Level of each style's wet sound against version 1's, in dB: still, moving
/// and soft start, for room, hall, plate and chamber.
const TRIM_DB: [[f64; 3]; 4] = [[-2.0764, -2.0153, 0.1388], [-0.9138, -0.8035, 0.1518], [-0.5518, -0.4537, 0.0991], [-1.4602, -1.3556, 0.0821]];
/// Diffusion from here up spreads fully; below it, part of the sound goes in
/// unspread.
const SPREAD_FULL: f64 = 0.7;
/// Samples written again past the end of a line, so a read never wraps.
const MIRROR: usize = 16;

/// Version 2: how far apart the delays of each spreading step lie at size 0.5,
/// for room, hall, plate and chamber.
const SPREAD_MS: [[f64; STEPS]; 4] = [[2.0, 4.0, 8.0, 13.0], [5.0, 10.0, 20.0, 36.0], [2.5, 5.0, 10.0, 18.0], [4.0, 8.0, 14.0, 26.0]];

/// What differs between the three tunings of a space.
#[derive(Clone, Copy)]
struct Tune {
    /// Where the line lengths sit between shortest and longest.
    skew: f64,
    /// Seed of the line and reflection jitter.
    seed: u32,
    movement: f64,
    diffuse: f64,
    reflect: f64,
    /// Low pass on later reflections.
    early_hz: f64,
}

const TUNES: [Tune; 3] = [
    Tune { skew: 1.0, seed: 1, movement: 1.0, diffuse: 1.0, reflect: 1.0, early_hz: 9000.0 },
    Tune { skew: 0.95, seed: 7, movement: 1.1, diffuse: 1.06, reflect: 0.96, early_hz: 5500.0 },
    Tune { skew: 1.25, seed: 23, movement: 1.6, diffuse: 0.9, reflect: 1.04, early_hz: 14000.0 },
];

fn next(z: &mut u32) -> f64 {
    *z ^= *z << 13;
    *z ^= *z >> 17;
    *z ^= *z << 5;
    *z as f64 / u32::MAX as f64
}

fn prime_from(mut n: usize) -> usize {
    loop {
        if n > 3 && !n.is_multiple_of(2) && (3..).step_by(2).take_while(|d| d * d <= n).all(|d| !n.is_multiple_of(d)) {
            return n;
        }
        n += 1;
    }
}

#[derive(Clone, Copy, Default)]
struct Tap {
    delay: usize,
    gain: f32,
    /// Reflections met on the way; later ones are damped.
    order: u8,
}

/// Early reflections for one ear.
#[derive(Clone, Copy)]
struct Ear {
    taps: [Tap; TAPS],
    count: usize,
}

fn image_taps(shape: &Shape, tune: &Tune, scale: f64, ear: f64) -> Ear {
    let mut e = Ear { taps: [Tap::default(); TAPS], count: 0 };
    if shape.room[0] == 0.0 {
        // A plate answers at once and densely.
        let mut z = tune.seed.wrapping_mul(2_654_435_761) ^ if ear < 0.0 { 0x9e37_79b9 } else { 0x517c_c1b7 };
        for k in 0..48 {
            let t = (k as f64 + next(&mut z)) / 48.0;
            let delay = (48.0 + t * t * 1900.0 * scale) as usize;
            // Alternating signs keep the lows from adding up.
            let sign = if k % 2 == 0 { 1.0 } else { -1.0 };
            e.taps[k] = Tap { delay, gain: (sign * pow(10.0, -t)) as f32, order: if t > 0.5 { 2 } else { 1 } };
        }
        e.count = 48;
    } else {
        let room = [shape.room[0] * scale, shape.room[1] * scale, shape.room[2] * scale];
        let source = [room[0] * 0.31, room[1] * 0.19, room[2] * 0.42];
        let listener = [room[0] * 0.58 + ear * 0.09, room[1] * 0.71, room[2] * 0.47];
        let distance = |p: [f64; 3]| sqrt((0..3).map(|a| (p[a] - listener[a]) * (p[a] - listener[a])).sum::<f64>());
        let direct = distance(source);
        let reflect = (shape.reflect * tune.reflect).min(0.95);
        for x in -3i32..=3 {
            for y in -3i32..=3 {
                for z in -3i32..=3 {
                    let order = x.abs() + y.abs() + z.abs();
                    if order == 0 || order > 3 {
                        continue;
                    }
                    let image = |k: i32, axis: usize| k as f64 * room[axis] + if k % 2 == 0 { source[axis] } else { room[axis] - source[axis] };
                    let d = distance([image(x, 0), image(y, 1), image(z, 2)]);
                    let delay = ((d - direct) / 343.0 * RATE).max(1.0) as usize;
                    // A wall's sign is not audible by itself; alternating keeps the sum even.
                    let sign = if (x * 3 + y * 5 + z).rem_euclid(2) == 0 { 1.0 } else { -1.0 };
                    let gain = sign * pow(reflect, order as f64) * direct / d;
                    e.taps[e.count] = Tap { delay, gain: gain as f32, order: order as u8 };
                    e.count += 1;
                }
            }
        }
    }
    // Unit energy, so Early / late is a true balance.
    let energy: f64 = e.taps[..e.count].iter().map(|t| (t.gain * t.gain) as f64).sum();
    let norm = (1.0 / sqrt(energy.max(1e-9))) as f32;
    for t in &mut e.taps[..e.count] {
        t.gain *= norm;
    }
    e
}

/// A second-order shelf with the widest flat slope.
#[derive(Clone, Copy)]
struct Shelf {
    b: [f64; 3],
    a: [f64; 2],
}

impl Shelf {
    /// `gain` as a factor.
    fn new(hz: f64, gain: f64, high: bool) -> Shelf {
        let a = sqrt(gain.max(1e-6));
        let w = 2.0 * PI * hz.min(RATE * 0.45) / RATE;
        let (c, alpha) = (cos(w), sin(w) * core::f64::consts::FRAC_1_SQRT_2);
        let s = if high { -1.0 } else { 1.0 };
        let k = 2.0 * sqrt(a) * alpha;
        let a0 = (a + 1.0) + s * (a - 1.0) * c + k;
        let b = [
            a * ((a + 1.0) - s * (a - 1.0) * c + k) / a0,
            s * 2.0 * a * ((a - 1.0) - s * (a + 1.0) * c) / a0,
            a * ((a + 1.0) - s * (a - 1.0) * c - k) / a0,
        ];
        Shelf { b, a: [-s * 2.0 * ((a - 1.0) + s * (a + 1.0) * c) / a0, ((a + 1.0) + s * (a - 1.0) * c - k) / a0] }
    }
}

/// The shelves of two lines, run at once.
#[derive(Clone, Copy)]
struct Shelves {
    b: [F2; 3],
    a: [F2; 2],
    z: [F2; 2],
}

impl Shelves {
    fn new() -> Shelves {
        let zero = F2::splat(0.0);
        Shelves { b: [zero; 3], a: [zero; 2], z: [zero; 2] }
    }
    fn set(&mut self, [p, q]: [Shelf; 2]) {
        self.b = core::array::from_fn(|i| F2::new(p.b[i], q.b[i]));
        self.a = core::array::from_fn(|i| F2::new(p.a[i], q.a[i]));
    }
    #[inline(always)]
    fn tick(&mut self, x: F2) -> F2 {
        let y = self.b[0] * x + self.z[0];
        self.z[0] = (self.b[1] * x - self.a[0] * y + self.z[1]).flush();
        self.z[1] = (self.b[2] * x - self.a[1] * y).flush();
        y
    }
}

/// Two neighbouring lines of the tail, side by side. The first of each pair
/// takes the left input, the second the right.
struct Pair {
    buf: [Box<[f32; LINE_SIZE + MIRROR]>; 2],
    length: [f64; 2],
    ap: F2,
    gain: F2,
    low: Shelves,
    high: Shelves,
    air: Shelves,
    phase: [f64; 2],
    speed: [f64; 2],
    /// Movement at the two ends of the current grid piece, in samples.
    sway: [F2; 2],
}

struct Pass {
    buf: Vec<f32>,
    at: usize,
}

impl Pass {
    fn new(len: usize) -> Pass {
        Pass { buf: vec![0.0; len], at: 0 }
    }
    #[inline(always)]
    fn tick(&mut self, x: f64, g: f64) -> f64 {
        let d = self.buf[self.at] as f64;
        let y = d - g * x;
        let store = x + g * y;
        self.buf[self.at] = if store.abs() < 1e-18 { 0.0 } else { store as f32 };
        self.at += 1;
        if self.at == self.buf.len() {
            self.at = 0;
        }
        y
    }
}

/// What one sample of a tail takes.
#[derive(Clone, Copy)]
struct Step {
    input: [f64; 2],
    /// Position within the movement grid, 0 to 1.
    along: f64,
    diffusion: f64,
    freeze: f64,
}

/// One space: its early reflections, diffusers and tail.
struct Engine {
    shape: Shape,
    tune: Tune,
    ears: [Ear; 2],
    early: [OnePole; 2],
    diffusers: [[Pass; DIFFUSERS]; 2],
    /// Version 2 only: what takes the place of the later all-passes.
    spread: Option<[Spread; 2]>,
    style: Option<Style>,
    /// Version 2's level against version 1's.
    trim: f64,
    /// Still only: cosine and sine of each mixer turn at the two ends of the
    /// current grid piece.
    turn: [[(f64, f64); LINES / 2]; 2],
    tail: [Pair; LINES / 2],
    at: usize,
    /// The grid position, rate and depth `sway` was worked out for.
    swayed: Option<(i64, f64, f64)>,
    /// Level of the tail, so its loudness does not depend on the decay.
    norm: f64,
    decay_s: f64,
    total: f64,
    early_a: f64,
}

impl Engine {
    fn new(space: usize, tuning: usize, size: f64, style: Option<Style>) -> Engine {
        let shape = SHAPES[space];
        let tune = TUNES[tuning];
        let scale = 0.5 + size;
        let mut z = tune.seed.wrapping_mul(747_796_405).wrapping_add(space as u32 + 1) | 1;
        let (lo, hi) = (shape.lines_ms.0 * scale, shape.lines_ms.1 * scale);
        let mut taken: Vec<usize> = Vec::new();
        let mut line = |i: usize| {
                let t = pow((i as f64 + 0.15 + 0.7 * next(&mut z)) / LINES as f64, tune.skew);
                let mut length = prime_from((lo * pow(hi / lo, t) * RATE * 1e-3) as usize);
                while taken.contains(&length) {
                    length = prime_from(length + 1);
                }
                taken.push(length);
                (length as f64, 2.0 * PI * next(&mut z), 0.7 + 0.6 * next(&mut z))
        };
        let mut total = 0.0;
        let tail: [Pair; LINES / 2] = core::array::from_fn(|k| {
            let lines = [line(2 * k), line(2 * k + 1)];
            total += lines[0].0;
            total += lines[1].0;
            Pair {
                buf: core::array::from_fn(|_| vec![0.0; LINE_SIZE + MIRROR].try_into().expect("the line's size")),
                length: lines.map(|l| l.0),
                ap: F2::splat(0.0),
                gain: F2::splat(0.0),
                low: Shelves::new(),
                high: Shelves::new(),
                air: Shelves::new(),
                phase: lines.map(|l| l.1),
                speed: lines.map(|l| l.2),
                sway: [F2::splat(0.0); 2],
            }
        });
        // Diffuser lengths of Dattorro's figure at 48 kHz; the right side differs.
        let lengths = [[229, 173, 613, 447], [241, 191, 593, 431]];
        let trim = style.map_or(1.0, |style| pow(10.0, TRIM_DB[space][style as usize] / 20.0));
        let ears = [-1.0, 1.0].map(|side| {
            let mut ear = image_taps(&shape, &tune, scale, side);
            if style.is_some() {
                for tap in &mut ear.taps[..ear.count] {
                    tap.gain = (tap.gain as f64 * trim) as f32;
                }
            }
            ear
        });
        Engine {
            shape,
            tune,
            ears,
            early: Default::default(),
            diffusers: lengths.map(|side| side.map(Pass::new)),
            spread: style.map(|_| core::array::from_fn(|c| Spread::new(SPREAD_MS[space].map(|ms| ms * scale), space as u32 * 977 + c as u32 * 7919 + 1))),
            style,
            trim,
            turn: [[(1.0, 0.0); LINES / 2]; 2],
            tail,
            at: 0,
            swayed: None,
            norm: 1.0,
            decay_s: shape.natural_s,
            total,
            early_a: 1.0,
        }
    }

    /// Clears what the filters of the tail still hold.
    fn hush(&mut self) {
        for t in &mut self.tail {
            t.ap = F2::splat(0.0);
            t.low.z = [F2::splat(0.0); 2];
            t.high.z = [F2::splat(0.0); 2];
            t.air.z = [F2::splat(0.0); 2];
        }
    }

    fn reset(&mut self) {
        for s in self.spread.iter_mut().flatten() {
            s.reset();
        }
        self.early = Default::default();
        for side in &mut self.diffusers {
            for p in side {
                p.buf.fill(0.0);
                p.at = 0;
            }
        }
        for t in &mut self.tail {
            for buf in &mut t.buf {
                buf.fill(0.0);
            }
        }
        self.hush();
        self.at = 0;
        self.swayed = None;
    }

    fn update(&mut self, p: &Params) {
        let asked = p.get(DECAY);
        let mid = if asked > 0.0 { asked.max(0.1) } else { self.shape.natural_s * (0.6 + 0.8 * p.get(SIZE)) };
        self.decay_s = mid;
        let low = mid * p.get(LOW_DECAY);
        let high = mid * p.get(HIGH_DECAY);
        let top = high * (1.0 - 0.85 * p.get(DAMPING));
        for t in &mut self.tail {
            let lines = t.length.map(|length| {
                // -60 dB after the decay time, spread over this line's trips.
                let gain = |seconds: f64| pow(10.0, -3.0 * length / (RATE * seconds.max(0.05)));
                let middle = gain(mid);
                let shelves = [
                    Shelf::new(p.get(LOW_HZ), gain(low) / middle, false),
                    Shelf::new(p.get(HIGH_HZ), gain(high) / middle, true),
                    Shelf::new(9000.0_f64.max(p.get(HIGH_HZ)), gain(top) / gain(high), true),
                ];
                (middle, shelves)
            });
            t.gain = F2::new(lines[0].0, lines[1].0);
            t.low.set([lines[0].1[0], lines[1].1[0]]);
            t.high.set([lines[0].1[1], lines[1].1[1]]);
            t.air.set([lines[0].1[2], lines[1].1[2]]);
        }
        self.norm = sqrt(13.816 * self.total / (2.0 * RATE * mid)) * self.trim;
        self.early_a = OnePole::coef(self.tune.early_hz * (1.0 - 0.6 * p.get(DAMPING)));
    }

    fn set_grid(&mut self, frame: i64, rate: f64, depth: f64) {
        let grid = frame.div_euclid(GRID) * GRID;
        // The end of the piece before is the start of this one.
        let follows = self.swayed == Some((grid - GRID, rate, depth));
        self.swayed = Some((grid, rate, depth));
        if self.style == Some(Style::Still) {
            let amount = depth * 6.0 * self.shape.movement * self.tune.movement;
            let at = |grid: i64| {
                core::array::from_fn(|k| {
                    let angle = amount * sin(2.0 * PI * rate * (0.55 + 0.13 * k as f64) * (grid as f64 / RATE) + 2.3 * k as f64);
                    (cos(angle), sin(angle))
                })
            };
            self.turn = [if follows { self.turn[1] } else { at(grid) }, at(grid + GRID)];
            return;
        }
        let depth = depth * 48.0 * self.shape.movement * self.tune.movement;
        for t in &mut self.tail {
            // Movement at a grid position of the song.
            let at = |grid: i64| {
                let one = |l: usize| depth * sin(2.0 * PI * rate * t.speed[l] * (grid as f64 / RATE) + t.phase[l]);
                F2::new(one(0), one(1))
            };
            let start = if follows { t.sway[1] } else { at(grid) };
            t.sway = [start, at(grid + GRID)];
        }
    }

    /// The early reflections of one sample, while the pre-delay is moving.
    fn early_one(&mut self, pre: &[Line; 2], head: &Head, table: &[f32], density: f64) -> [f64; 2] {
        let weight = [1.0, 1.0, density, density * density];
        let mut early = [0.0; 2];
        for (c, ear) in self.ears.iter().enumerate() {
            let (mut first, mut later) = (0.0, 0.0);
            for t in &ear.taps[..ear.count] {
                let v = head.read(&pre[c], t.delay as f64, table) * t.gain as f64 * weight[t.order as usize];
                if t.order < 2 {
                    first += v;
                } else {
                    later += v;
                }
            }
            early[c] = first + self.early[c].low(later, self.early_a);
        }
        early
    }

    /// The early reflections of a whole piece, `n` samples already pushed, the
    /// pre-delay resting `back` samples. One tap at a time, two samples to a
    /// register; the sums are those of `early_one`.
    fn early_piece(&mut self, pre: &[Line; 2], back: usize, n: usize, density: &[f64; CHUNK], out: &mut [[f64; CHUNK]; 2]) {
        let once: [F2; CHUNK / 2] = core::array::from_fn(|j| F2::new(density[2 * j], density[2 * j + 1]));
        let twice = once.map(|d| d * d);
        for (c, ear) in self.ears.iter().enumerate() {
            let mut first = [F2::splat(0.0); CHUNK / 2];
            let mut later = [F2::splat(0.0); CHUNK / 2];
            for t in &ear.taps[..ear.count] {
                let back = back + t.delay;
                let spare: [f32; CHUNK];
                let heard: &[f32; CHUNK] = match pre[c].run(back, n).and_then(|s| s.try_into().ok()) {
                    Some(s) => s,
                    // A short piece, or one that wraps round the ring.
                    None => {
                        spare = core::array::from_fn(|i| if i < n { pre[c].get(back + n - 1 - i) as f32 } else { 0.0 });
                        &spare
                    }
                };
                let heard = heard.as_chunks::<2>().0;
                let gain = F2::splat(t.gain as f64);
                if t.order < 2 {
                    for (sum, x) in first.iter_mut().zip(heard) {
                        *sum = *sum + F2::widen(x) * gain;
                    }
                } else {
                    let weight = if t.order == 2 { &once } else { &twice };
                    for ((sum, x), w) in later.iter_mut().zip(heard).zip(weight) {
                        *sum = *sum + F2::widen(x) * gain * *w;
                    }
                }
            }
            let apart = |x: &[F2; CHUNK / 2], i: usize| if i.is_multiple_of(2) { x[i / 2].a() } else { x[i / 2].b() };
            for (i, y) in out[c].iter_mut().enumerate().take(n) {
                *y = apart(&first, i) + self.early[c].low(apart(&later, i), self.early_a);
            }
        }
    }

    /// One sample of the tail, stereo.
    #[inline]
    fn tick(&mut self, step: Step, table: &[f32]) -> [f64; 2] {
        let Step { input, along, diffusion, freeze } = step;
        let mut fed = input;
        let g = 0.75 * diffusion * self.shape.diffuse * self.tune.diffuse;
        // Version 2 keeps the two short all-passes and spreads eight ways after them.
        let series = if self.spread.is_some() { 2 } else { DIFFUSERS };
        for (c, x) in fed.iter_mut().enumerate() {
            for (k, p) in self.diffusers[c].iter_mut().take(series).enumerate() {
                *x = p.tick(*x, if k < 2 { g.min(if series == 2 { 0.6 } else { 0.8 }) } else { (g * 0.83).min(0.7) });
            }
        }
        let mut many = self.spread.as_mut().map(|s| [s[0].tick(fed[0]), s[1].tick(fed[1])]);
        if let Some(many) = &mut many {
            if diffusion < SPREAD_FULL {
                // Equal power from the sound as it came in to the spread one.
                let part = (diffusion.max(0.0) / SPREAD_FULL) * PI * 0.5;
                let (whole, spread) = (cos(part) / (2.0 * core::f64::consts::SQRT_2), sin(part));
                for (ways, x) in many.iter_mut().zip(fed) {
                    for v in ways {
                        *v = x * whole + *v * spread;
                    }
                }
            }
        }

        let mask = LINE_SIZE - 1;
        let one = F2::splat(1.0);
        let mut s = [0.0; LINES];
        let mut h = [F2::splat(0.0); LINES / 2];
        for (k, t) in self.tail.iter_mut().enumerate() {
            let raw = match self.style {
                None => {
                    let d = F2::new(t.length[0], t.length[1]) + t.sway[0] + F2::splat(along) * (t.sway[1] - t.sway[0]);
                    let whole = [(d.a() - 0.5) as usize, (d.b() - 0.5) as usize];
                    let frac = d - F2::new(whole[0] as f64, whole[1] as f64);
                    let at = [(self.at + LINE_SIZE - whole[0]) & mask, (self.at + LINE_SIZE - whole[1]) & mask];
                    let near = F2::new(t.buf[0][at[0]] as f64, t.buf[1][at[1]] as f64);
                    let far = F2::new(t.buf[0][(at[0] + mask) & mask] as f64, t.buf[1][(at[1] + mask) & mask] as f64);
                    // All-pass interpolation keeps the level flat while the line moves.
                    let a = (one - frac) / (one + frac);
                    far + a * (near - t.ap)
                }
                // Lengths are whole samples.
                Some(Style::Still) => F2::new(t.buf[0][(self.at + LINE_SIZE - t.length[0] as usize) & mask] as f64, t.buf[1][(self.at + LINE_SIZE - t.length[1] as usize) & mask] as f64),
                Some(Style::Moving | Style::SoftStart) => {
                    // Frozen, the lines come to rest on whole samples, so nothing is lost.
                    let sway = (t.sway[0] + F2::splat(along) * (t.sway[1] - t.sway[0])) * F2::splat(1.0 - freeze);
                    let d = F2::new(t.length[0], t.length[1]) + sway;
                    let read = |line: &[f32; LINE_SIZE + MIRROR], d: f64| {
                        let whole = d as usize;
                        let pos = (d - whole as f64) * 256.0;
                        let row = (pos as usize).min(255);
                        let rows: &[f32; 32] = table[row * 16..row * 16 + 32].try_into().expect("two rows of the table");
                        let oldest = (self.at + LINE_SIZE - (whole + 8)) & mask;
                        interpolate(rows, pos - row as f64, line[oldest..oldest + 16].try_into().expect("inside the mirrored line"))
                    };
                    F2::new(read(&t.buf[0], d.a()), read(&t.buf[1], d.b()))
                }
            };
            let raw = raw.flush();
            t.ap = raw;
            let lossy = t.air.tick(t.high.tick(t.low.tick(raw * t.gain)));
            h[k] = lossy + F2::splat(freeze) * (raw - lossy);
            (s[2 * k], s[2 * k + 1]) = (h[k].a(), h[k].b());
        }

        // The two sides leave on orthogonal sign patterns.
        let mut late = [0.0; 2];
        for (i, &v) in s.iter().enumerate() {
            late[0] += if (i & 1) ^ ((i >> 2) & 1) == 0 { v } else { -v };
            late[1] += if ((i >> 1) & 1) ^ ((i >> 3) & 1) == 0 { v } else { -v };
        }
        if let (Some(many), Some(Style::Still | Style::Moving)) = (&many, self.style) {
            // The spread sound is heard from the start, not only after a trip round the lines.
            for (out, ways) in late.iter_mut().zip(many) {
                for (i, v) in ways.iter().enumerate() {
                    *out += if (i ^ (i >> 2)) & 1 == 0 { *v } else { -*v };
                }
            }
        }
        late[0] *= 0.25 * self.norm;
        late[1] *= 0.25 * self.norm;

        // Hadamard: first within each pair, then across them.
        for v in &mut h {
            *v = v.swap() + *v * F2::new(1.0, -1.0);
        }
        let mut step = 1;
        while step < LINES / 2 {
            for block in (0..LINES / 2).step_by(step * 2) {
                for i in block..block + step {
                    let (a, b) = (h[i], h[i + step]);
                    h[i] = a + b;
                    h[i + step] = a - b;
                }
            }
            step *= 2;
        }
        if self.style == Some(Style::Still) {
            // Each line's first channel with the second of the line three on, turning slowly.
            let mut first: [f64; LINES / 2] = core::array::from_fn(|k| h[k].a());
            let mut second: [f64; LINES / 2] = core::array::from_fn(|k| h[k].b());
            for k in 0..LINES / 2 {
                let [(c0, s0), (c1, s1)] = [self.turn[0][k], self.turn[1][k]];
                let (c, s) = (c0 + (c1 - c0) * along, s0 + (s1 - s0) * along);
                // Between the two the pair falls short of one, which would
                // drain a held tail; this keeps the turn a turn.
                let whole = 1.0 / sqrt(c * c + s * s);
                let (c, s) = (c * whole, s * whole);
                let j = (k + 3) % (LINES / 2);
                let (x, y) = (first[k], second[j]);
                (first[k], second[j]) = (c * x - s * y, s * x + c * y);
            }
            h = core::array::from_fn(|k| F2::new(first[k], second[k]));
        }
        let open = 1.0 - freeze;
        let fed = F2::new(fed[0], fed[1]);
        for (k, t) in self.tail.iter_mut().enumerate() {
            let sign = if k & 1 == 0 { 1.0 } else { -1.0 };
            // Each line gets its own way of the spread sound, at the level one feed had.
            let fed = many.map_or(fed, |m| F2::new(m[0][k], m[1][k]) * F2::splat(2.0 * core::f64::consts::SQRT_2));
            let v = h[k] * F2::splat(0.25) + F2::splat(sign) * fed * F2::splat(open) * F2::splat(core::f64::consts::FRAC_1_SQRT_2) * F2::splat(0.5);
            for (buf, v) in t.buf.iter_mut().zip([v.a(), v.b()]) {
                let v = if v.abs() < 1e-18 { 0.0 } else { v as f32 };
                buf[self.at] = v;
                if self.at < MIRROR {
                    buf[LINE_SIZE + self.at] = v;
                }
            }
        }
        self.at = (self.at + 1) & mask;
        late
    }
}

struct Reverb {
    engines: [Option<Engine>; 2],
    pre: [Line; 2],
    head: Head,
    table: Vec<f32>,
    in_low: [OnePole; 2],
    in_high: [OnePole; 2],
    out_low: [OnePole; 2],
    out_high: [OnePole; 2],
    tilt: [Tilt; 2],
    duck: Duck,
    freeze: f64,
    gate_env: f64,
    gate_gain: f64,
    gate_left: u64,
    /// Samples in a row with nothing coming in or out of the spaces.
    quiet: u64,
    /// The last piece could have been left out altogether.
    resting: bool,
    in_lo: f64,
    in_hi: f64,
    out_lo: f64,
    out_hi: f64,
    tilt_a: f64,
    /// Early / late and Blend last seen, and their equal-power gains.
    turned: (f64, f64),
    parts: [f64; 4],
}

impl Tool for Reverb {
    fn build_up(&self) -> usize {
        // A quarter of the decay: what the old tail still holds is 15 dB down.
        let decay = self.engines[0].as_ref().map_or(0.0, |e| e.decay_s);
        ((decay / 4.0).min(2.0) * RATE) as usize
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if space::planted::planted(space::planted::Fault::Leftover) {
            return;
        }
        for e in self.engines.iter_mut().flatten() {
            e.reset();
        }
        for l in &mut self.pre {
            l.reset();
        }
        self.head.reset();
        self.in_low = Default::default();
        self.in_high = Default::default();
        self.out_low = Default::default();
        self.out_high = Default::default();
        self.tilt = Default::default();
        self.duck.reset();
        self.freeze = -1.0;
        self.gate_env = 0.0;
        self.gate_gain = 0.0;
        self.gate_left = 0;
        self.quiet = SLEEP;
        self.resting = false;
    }

    fn settled(&self) -> bool {
        // A tool that never falls quiet is never settled.
        #[cfg(test)]
        if space::planted::planted(space::planted::Fault::Hiss) {
            return false;
        }
        self.resting
    }

    fn update(&mut self, p: &Params) {
        if self.resting {
            // Nothing is heard, so a new setting is taken up at once.
            self.freeze = -1.0;
            self.head.reset();
        }
        for e in self.engines.iter_mut().flatten() {
            e.update(p);
        }
        let cut = |hz: f64, off: bool, open: f64| if off { open } else { OnePole::coef(hz) };
        self.in_lo = cut(p.get(IN_LO), p.get(IN_LO) <= 20.5, 0.0);
        self.in_hi = cut(p.get(IN_HI), p.get(IN_HI) >= 19990.0, 1.0);
        self.out_lo = cut(p.get(OUT_LO), p.get(OUT_LO) <= 20.5, 0.0);
        self.out_hi = cut(p.get(OUT_HI), p.get(OUT_HI) >= 19990.0, 1.0);
        self.tilt_a = OnePole::coef(1000.0);
        self.duck.update(p);
    }

    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let p = io.params;
        let note = p.get(PRE_SYNC) as usize;
        let pre = if note == 0 {
            p.get(PRE_MS) * RATE * 1e-3
        } else {
            io.quarter * NOTE_QUARTERS[note - 1]
        };
        self.head.aim(round(pre.min(RATE)));

        let frozen = if p.get(FREEZE) >= 0.5 { 1.0 } else { 0.0 };
        if self.freeze < 0.0 {
            self.freeze = frozen;
        }
        let mut lead = [[0.0f64; CHUNK]; 2];
        match io.key() {
            Some((l, r)) => {
                for i in 0..n {
                    lead[0][i] = l[i] as f64;
                    lead[1][i] = r[i] as f64;
                }
            }
            None => {
                for i in 0..n {
                    lead[0][i] = io.left[i] as f64;
                    lead[1][i] = io.right[i] as f64;
                }
            }
        }
        let (rate, depth) = (p.get(MOD_RATE), p.get(MOD_DEPTH));
        let glide = time_coef(10.0, RATE);
        let gating = p.get(GATE) >= 0.5;
        let (gate_open, gate_fall) = (time_coef(1.0, RATE), time_coef(p.get(GATE_RELEASE), RATE));
        let env_fall = time_coef(20.0, RATE);
        let threshold = db_to_lin(p.get(GATE_THRESHOLD));
        let hold = (p.get(GATE_HOLD) * RATE * 1e-3) as u64;

        // What goes in: filtered, into the pre-delay, and read back for the tails.
        let rest = self.head.resting();
        let mut freeze_at = [0.0; CHUNK];
        let mut late_in = [[0.0; 2]; CHUNK];
        let mut density = [0.0; CHUNK];
        // The early reflections of each space.
        let mut early = [[[0.0f64; CHUNK]; 2]; 2];
        let mut heard = false;
        for i in 0..n {
            self.freeze += glide * (frozen - self.freeze);
            if (self.freeze - frozen).abs() < 1e-6 {
                self.freeze = frozen;
            }
            freeze_at[i] = self.freeze;

            let mut x = [io.left[i] as f64, io.right[i] as f64];
            for c in 0..2 {
                if self.in_lo > 0.0 {
                    x[c] = self.in_low[c].high(x[c], self.in_lo);
                }
                if self.in_hi < 1.0 {
                    x[c] = self.in_high[c].low(x[c], self.in_hi);
                }
                x[c] *= 1.0 - self.freeze;
            }
            heard |= x != [0.0; 2];
            self.pre[0].push(x[0] * 0.8 + x[1] * 0.2);
            self.pre[1].push(x[1] * 0.8 + x[0] * 0.2);
            late_in[i] = [self.head.read(&self.pre[0], 0.0, &self.table), self.head.read(&self.pre[1], 0.0, &self.table)];
            density[i] = io.ramp(DENSITY, i);
            if rest.is_none() {
                for (engine, early) in self.engines.iter_mut().zip(&mut early) {
                    if let Some(e) = engine {
                        let y = e.early_one(&self.pre, &self.head, &self.table, density[i]);
                        (early[0][i], early[1][i]) = (y[0], y[1]);
                    }
                }
            }
            self.head.step();
        }
        let asleep = !heard && self.quiet >= SLEEP;
        if let (Some(back), false) = (rest, asleep) {
            for (engine, early) in self.engines.iter_mut().zip(&mut early) {
                if let Some(e) = engine {
                    e.early_piece(&self.pre, back, n, &density, early);
                }
            }
        }

        let mut wet = [[0.0f64; CHUNK]; 2];
        let mut grid = i64::MIN;
        let mut silent = !heard;
        for i in 0..n {
            let at = io.frame + i as i64;
            if !asleep && at.div_euclid(GRID) != grid {
                grid = at.div_euclid(GRID);
                for e in self.engines.iter_mut().flatten() {
                    e.set_grid(at, rate, depth);
                }
            }
            let along = at.rem_euclid(GRID) as f64 / GRID as f64;
            let freeze = freeze_at[i];

            let (balance, blend) = (io.ramp(BALANCE, i), io.ramp(BLEND, i));
            if (balance, blend) != self.turned {
                self.turned = (balance, blend);
                let (b, x) = (balance * PI * 0.5, blend * PI * 0.5);
                self.parts = [cos(b), sin(b), cos(x), sin(x)];
            }
            let [early_g, late_g, first_g, second_g] = self.parts;
            let weights = if self.engines[1].is_some() { [first_g, second_g] } else { [1.0, 0.0] };
            let diffusion = io.ramp(DIFFUSION, i);
            let mut y = [0.0; 2];
            for ((engine, weight), early) in self.engines.iter_mut().zip(weights).zip(&early) {
                let Some(e) = engine else { continue };
                if asleep {
                    continue;
                }
                let late = e.tick(Step { input: late_in[i], along, diffusion, freeze }, &self.table);
                for c in 0..2 {
                    // The shelves can idle for ever some 500 dB down.
                    silent &= early[c][i] == 0.0 && late[c].abs() < HUSH;
                    // The early part is silent while frozen, like the input.
                    y[c] += weight * (early_g * early[c][i] * (1.0 - freeze) + late_g * late[c]);
                }
            }

            let tilt = io.ramp(OUT_TILT, i);
            for c in 0..2 {
                if self.out_lo > 0.0 {
                    y[c] = self.out_low[c].high(y[c], self.out_lo);
                }
                if self.out_hi < 1.0 {
                    y[c] = self.out_high[c].low(y[c], self.out_hi);
                }
                if tilt != 0.0 {
                    y[c] = self.tilt[c].run(y[c], tilt, self.tilt_a);
                }
            }
            let width = io.ramp(WIDTH, i);
            let mid = (y[0] + y[1]) * 0.5;
            let side = (y[0] - y[1]) * 0.5 * width;
            y = [mid + side, mid - side];

            if gating {
                let peak = lead[0][i].abs().max(lead[1][i].abs());
                self.gate_env = flush(if peak > self.gate_env { peak } else { self.gate_env + env_fall * (peak - self.gate_env) });
                if self.gate_env >= threshold {
                    self.gate_left = hold;
                } else {
                    self.gate_left = self.gate_left.saturating_sub(1);
                }
                let target = if self.gate_left > 0 { 1.0 } else { 0.0 };
                let c = if target > self.gate_gain { gate_open } else { gate_fall };
                self.gate_gain = flush(self.gate_gain + c * (target - self.gate_gain));
                y[0] *= self.gate_gain;
                y[1] *= self.gate_gain;
            }
            wet[0][i] = y[0];
            wet[1][i] = y[1];
        }

        let before = self.quiet;
        self.quiet = if silent { self.quiet.saturating_add(n as u64) } else { 0 };
        if before < SLEEP && self.quiet >= SLEEP {
            for e in self.engines.iter_mut().flatten() {
                e.hush();
            }
        }
        self.duck.run(p, &mut wet, &lead, n, io.frame);
        // Left out for good only once a gate has closed and ducking has let go too.
        self.resting = self.quiet >= SLEEP
            && self.duck.at_rest()
            && (!gating || (self.gate_env == 0.0 && self.gate_gain == 0.0))
            && lead.iter().flatten().all(|&v| v == 0.0);
        let listening = p.get(DUCK + space::DUCK_CONTROLS - 1) >= 0.5;
        let dry = if p.get(DRY) >= 0.5 && !listening { 1.0 } else { 0.0 };
        for i in 0..n {
            let db = io.ramp(AMOUNT, i);
            let g = if db <= -60.0 { 0.0 } else { gain_fast(db) };
            io.left[i] = (io.left[i] as f64 * dry + wet[0][i] * g) as f32;
            io.right[i] = (io.right[i] as f64 * dry + wet[1][i] * g) as f32;
        }
        io.meters[0] = self.duck.duck_db() as f32;
        io.meters[1] = self.duck.clear_db() as f32;
        io.meters[2] = self.engines[0].as_ref().map_or(0.0, |e| e.decay_s) as f32;
        #[cfg(test)]
        space::planted::spoil(io);
    }
}

/// Version 2's controls: version 1's, and how its tail is built.
const CONTROLS_2: &[Control] = &{
    let mut all = [CONTROLS[0]; CONTROLS.len() + 1];
    let mut i = 0;
    while i < CONTROLS.len() {
        all[i] = CONTROLS[i];
        i += 1;
    }
    all[CONTROLS.len()] = Control::choice("tail", "Tail", &["in_tune", "drifting", "open_start", EARLIER], 0, "How the tail of the room sounds.")
        .heard_as(&[
            "Smooth almost at once, and high notes stay in tune.",
            "As smooth, with a slight drift of pitch in the tail.",
            "Drifting, and the first moment stays more open before the tail fills in.",
            "The earlier reverb: the tail is slower to turn smooth, and high notes can fizz.",
        ])
        .structural();
    all
};

fn make(params: &Params) -> Box<dyn Tool> {
    build(params, None)
}

fn make_fine(params: &Params) -> Box<dyn Tool> {
    let style = match params.get(CONTROLS.len()) as usize {
        1 => Style::Moving,
        2 => Style::SoftStart,
        _ => Style::Still,
    };
    build(params, Some(style))
}

fn build(params: &Params, style: Option<Style>) -> Box<dyn Tool> {
    let tuning = params.get(TUNING) as usize;
    let size = params.get(SIZE);
    let second = params.get(SPACE_B) as usize;
    let mut t = Reverb {
        engines: [Some(Engine::new(params.get(SPACE) as usize, tuning, size, style)), (second > 0).then(|| Engine::new(second - 1, tuning, size, style))],
        pre: [Line::new(PRE_LINE - 32), Line::new(PRE_LINE - 32)],
        head: Head::default(),
        table: space::sinc_table(),
        in_low: Default::default(),
        in_high: Default::default(),
        out_low: Default::default(),
        out_high: Default::default(),
        tilt: Default::default(),
        duck: Duck::new(DUCK),
        freeze: -1.0,
        gate_env: 0.0,
        gate_gain: 0.0,
        gate_left: 0,
        quiet: SLEEP,
        resting: false,
        in_lo: 0.0,
        in_hi: 1.0,
        out_lo: 0.0,
        out_hi: 1.0,
        tilt_a: 1.0,
        turned: (-1.0, -1.0),
        parts: [0.0; 4],
    };
    t.update(params);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:reverb",
    version: 1,
    label: "Reverb",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: &["duck_db", "clear_db", "decay_s"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make,
}, Def {
    kind: "paw:reverb",
    version: 2,
    label: "Reverb",
    status: Status::Ready,
    controls: CONTROLS_2,
    groups: &[],
    key: true,
    meters: &["duck_db", "clear_db", "decay_s"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make: make_fine,
}];

#[cfg(test)]
mod tests {
    use super::space::planted::{self, plant, Fault};
    use super::*;
    use crate::testkit::*;

    const KIND: &str = "paw:reverb";
    const NEUTRAL: &str = r#"{"amount_db":-60}"#;
    const BUSY: &str = r#"{"space":"hall","amount_db":-6,"mod_depth":1,"predelay_ms":20,"duck_db":9,"clear":0.6,"space_b":"plate","blend":0.4,"gate":true,"gate_threshold_db":-40}"#;
    const SHORT: &str = r#"{"amount_db":0,"decay_s":0.2,"low_decay":1,"high_decay":1}"#;

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        plant(Fault::None);
        check_bypass(KIND, BUSY).unwrap();
        // The comparison sees a reverb that is not bypassed.
        let x = noise(9600, 1, -6.0);
        let run = render(&one_tool(KIND, BUSY, "", false), &[("T", &x)], 9600, Options::default()).unwrap();
        assert!(max_difference(run.post("T"), &x).0 > 0.01);

        check_neutral(KIND, NEUTRAL).unwrap();
        plant(Fault::Uneven);
        check_neutral(KIND, NEUTRAL).unwrap_err();

        plant(Fault::None);
        check_delay(KIND, NEUTRAL).unwrap();
        plant(Fault::Late);
        check_delay(KIND, NEUTRAL).unwrap_err();

        plant(Fault::None);
        check_start_position(KIND, BUSY).unwrap();
        plant(Fault::Leftover);
        check_start_position(KIND, BUSY).unwrap_err();

        plant(Fault::None);
        check_bad_input(KIND, SHORT, 144_000).unwrap();
        plant(Fault::Hiss);
        check_bad_input(KIND, SHORT, 144_000).unwrap_err();

        for (control, from, to) in [("amount_db", -40.0, 6.0), ("width", 0.0, 2.0), ("early_late", 0.0, 1.0), ("diffusion", 0.0, 1.0), ("mod_depth", 0.0, 1.0), ("duck_db", 0.0, 30.0), ("clear", 0.0, 1.0), ("out_tilt_db", -12.0, 12.0)] {
            plant(Fault::None);
            check_sweep(KIND, r#"{"amount_db":-6}"#, control, from, to).unwrap_or_else(|e| panic!("{control}: {e}"));
        }
        // Wet only: a held or shifted reverb no longer lines up with the dry sound.
        for (control, from, to) in [("freeze", 0.0, 1.0), ("predelay_ms", 0.0, 200.0)] {
            check_sweep(KIND, r#"{"dry":false,"amount_db":-6}"#, control, from, to).unwrap_or_else(|e| panic!("{control}: {e}"));
        }
        plant(Fault::Stepped(AMOUNT, 12.0));
        check_sweep(KIND, r#"{"dry":false,"amount_db":0}"#, "amount_db", -40.0, 6.0).unwrap_err();
        plant(Fault::None);
    }

    #[test]
    fn playing_asks_for_no_memory() {
        plant(Fault::None);
        planted::check_allocations(&DEFS[0], BUSY).unwrap();
        plant(Fault::Allocates);
        let found = planted::check_allocations(&DEFS[0], BUSY).unwrap_err();
        assert!(found.starts_with("playing"), "{found}");
        plant(Fault::None);
    }

    #[test]
    fn the_piece_length_never_changes_the_sound() {
        let def = &DEFS[0];
        let params = planted::params(def, &[("space", 1.0), ("amount_db", -3.0), ("clear", 0.8), ("duck_db", 9.0), ("mod_depth", 1.0), ("gate", 1.0), ("space_b", 3.0), ("blend", 0.5)], &[]);
        planted::check_pieces(&mut || (def.make)(&params), &params).unwrap();
        planted::check_pieces(&mut || Box::new(planted::PerCall(0)), &params).unwrap_err();
    }

    #[test]
    fn resting_on_silence_changes_nothing() {
        plant(Fault::None);
        let def = &DEFS[0];
        let params = planted::params(def, &[("decay_s", 0.3), ("duck_db", 9.0), ("clear", 0.6), ("gate", 1.0), ("gate_threshold_db", -60.0), ("out_tilt_db", 3.0), ("amount_db", 0.0)], &[]);
        planted::check_rest(&mut || (def.make)(&params), &params, 2900000).unwrap();
        let found = planted::check_rest(&mut || Box::new(planted::Eager((def.make)(&params))), &params, 2900000).unwrap_err();
        assert!(found.starts_with("resting changes"), "{found}");
    }
}
