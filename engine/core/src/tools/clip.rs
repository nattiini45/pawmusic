//! `paw:clip`: a clipper in front of the limiter. Only what it takes away is
//! worked out: the difference between the curve and a straight line, four (or
//! eight) times oversampled (`over.rs`), and added to the untouched sound. Below
//! the threshold the output is the input, sample for sample, later by the
//! reported delay.
//!
//! Aliasing is reduced with the second-order antiderivative method (Parker,
//! Zavalishin and Le Bivic, DAFx 2016; Bilbao et al., IEEE SPL 2017); it is one
//! oversampled sample late, which is exactly what `over::latency` counts. The
//! soft knee is a parabola from `knee` below the threshold to as far above it.
//! Bands split with Linkwitz-Riley crossovers (Linkwitz, JAES 1976).

use crate::math::{db_to_lin, lin_to_db};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK, RATE, TURNS};
use crate::tools::drive::over::{self, Downsampler, Upsampler};
use crate::tools::limit::dsp::Delay;
use crate::tools::multiband::crossover::{Bands, Design, Signal, BANDS};

const THRESHOLD: usize = 0;
const KNEE: usize = 1;
const BANDS_CHOICE: usize = 2;
const SPLIT_LOW: usize = 3;
const SPLIT_HIGH: usize = 4;
const LOW_DB: usize = 5;
const OVERSAMPLING: usize = 8;
const LISTEN: usize = 9;

const CONTROLS: &[Control] = &[
    Control::linear("threshold_db", "Threshold", "dB", -24.0, 0.0, 0.0, 0.1, "Everything louder than this is shaved off."),
    Control::linear("knee_db", "Knee", "dB", 0.0, 12.0, 0.0, 0.1, "0 cuts hard at the threshold; more starts the curve that far below it."),
    Control::choice("bands", "Bands", &["one", "two", "three"], 0, "Clips the whole sound or up to three ranges on their own.").structural(),
    Control::log("split_low_hz", "Low split", "Hz", 40.0, 2000.0, 200.0, 1.0, "Where the low band ends."),
    Control::log("split_high_hz", "High split", "Hz", 800.0, 12000.0, 3000.0, 1.0, "Where the high band starts, with three bands."),
    Control::linear("low_db", "Low threshold", "dB", -12.0, 12.0, 0.0, 0.1, "Added to the threshold for the low band."),
    Control::linear("mid_db", "Middle threshold", "dB", -12.0, 12.0, 0.0, 0.1, "Added to the threshold for the middle band."),
    Control::linear("high_db", "High threshold", "dB", -12.0, 12.0, 0.0, 0.1, "Added to the threshold for the high band."),
    Control::choice("oversampling", "Oversampling", &["4x", "8x"], 0, "Higher keeps harsh fold-back further down and costs more.").structural(),
    Control::choice("listen", "Listen", &["off", "clipped"], 0, "Hear only what is shaved off.").fixed(),
];

/// Samples after the last change the way down still remembers.
const MEMORY: usize = 256;
/// Inputs the way up remembers; replaying them restores it exactly.
const PAST: usize = 64;
const MOST_BANDS: usize = 3;
/// The furthest a split point moves in one 16-sample piece of the song: an
/// octave in 25 ms, so sweeping a crossover through a tone does not bend it.
const GLIDE: f64 = 1.0092844;

/// The curve of one band: straight to `start`, a parabola to `end`, flat at
/// `top` beyond. Only the difference from a straight line is computed.
#[derive(Clone, Copy, Default)]
struct Knee {
    start: f64,
    end: f64,
    top: f64,
}

impl Knee {
    fn new(top: f64, knee_db: f64) -> Knee {
        let start = top * db_to_lin(-knee_db);
        Knee { start, end: 2.0 * top - start, top }
    }
    /// curve(x) - x, odd.
    #[inline(always)]
    fn change(&self, x: f64) -> f64 {
        let a = x.abs();
        if a <= self.start {
            return 0.0;
        }
        let d = if a < self.end {
            let t = a - self.start;
            -t * t / (2.0 * (self.end - self.start))
        } else {
            self.top - a
        };
        if x < 0.0 {
            -d
        } else {
            d
        }
    }
    /// The integral of `change`, even, zero below the start.
    #[inline(always)]
    fn area(&self, x: f64) -> f64 {
        let a = x.abs();
        if a <= self.start {
            return 0.0;
        }
        let w = self.end - self.start;
        if a < self.end {
            let t = a - self.start;
            return -t * t * t / (6.0 * w);
        }
        // Integral up to the end of the knee, then of top - x.
        let past = a - self.end;
        let at_end = self.top - self.end;
        -w * w / 6.0 + at_end * past - 0.5 * past * past
    }
    /// The integral of `area`, odd.
    #[inline(always)]
    fn volume(&self, x: f64) -> f64 {
        let a = x.abs();
        if a <= self.start {
            return 0.0;
        }
        let w = self.end - self.start;
        let v = if a < self.end {
            let t = a - self.start;
            -t * t * t * t / (24.0 * w)
        } else {
            let past = a - self.end;
            let at_end = self.top - self.end;
            -w * w * w / 24.0 - w * w / 6.0 * past + 0.5 * at_end * past * past - past * past * past / 6.0
        };
        if x < 0.0 {
            -v
        } else {
            v
        }
    }
    /// The change around `x1`, anti-aliased over three samples by the second
    /// antiderivative; exactly one sample late (Bilbao, Esqueda, Parker and
    /// Välimäki, "Antiderivative antialiasing for memoryless nonlinearities",
    /// IEEE Signal Processing Letters, 2017).
    #[inline(always)]
    fn smoothed(&self, x0: f64, x1: f64, x2: f64) -> f64 {
        const NEAR: f64 = 1e-4;
        if x0.abs() <= self.start && x1.abs() <= self.start && x2.abs() <= self.start {
            return 0.0;
        }
        let slope = |a: f64, b: f64| if (a - b).abs() > NEAR { (self.volume(a) - self.volume(b)) / (a - b) } else { self.area(0.5 * (a + b)) };
        if (x0 - x2).abs() > NEAR {
            return 2.0 / (x0 - x2) * (slope(x0, x1) - slope(x1, x2));
        }
        let mid = 0.5 * (x0 + x2);
        let gap = mid - x1;
        if gap.abs() > NEAR {
            2.0 / gap * (self.area(mid) + (self.volume(x1) - self.volume(mid)) / gap)
        } else {
            self.change((mid + 2.0 * x1) / 3.0)
        }
    }
}

struct Side {
    up: Vec<Upsampler>,
    /// The last inputs of each band, and how long each has been too quiet to clip.
    past: [[f64; PAST]; MOST_BANDS],
    loud: [usize; MOST_BANDS],
    /// The last two oversampled inputs of each band, newest first.
    last: [[f64; 2]; MOST_BANDS],
    down: Downsampler,
    quiet: usize,
}

struct Clip {
    factor: usize,
    count: usize,
    split: Option<(Design, Signal)>,
    /// Made with the split: see `Tool::unchanged`.
    turns: Option<Box<[Signal; TURNS]>>,
    split_now: [f64; 2],
    split_goal: [f64; 2],
    /// Not yet played since a reset, so the splits may jump.
    fresh: bool,
    side: [Side; 2],
    dry: Delay,
    knees: [Knee; MOST_BANDS],
    /// The most an oversampled value can be of the largest input.
    reach: f64,
    past_at: usize,
    listen: bool,
    /// The shaved amount on the meter, falling back slowly so a reading
    /// between two hits still shows them.
    shown: f64,
}

impl Tool for Clip {
    fn latency(&self) -> usize {
        over::latency(self.factor)
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if crate::tools::reverb::space::planted::planted(crate::tools::reverb::space::planted::Fault::Leftover) {
            return;
        }
        if let Some((_, s)) = &mut self.split {
            s.clear();
        }
        self.turns.iter_mut().for_each(|t| t.iter_mut().for_each(Signal::clear));
        for s in &mut self.side {
            s.up.iter_mut().for_each(Upsampler::reset);
            s.down.reset();
            s.last = [[0.0; 2]; MOST_BANDS];
            s.past = [[0.0; PAST]; MOST_BANDS];
            s.loud = [PAST; MOST_BANDS];
            s.quiet = MEMORY;
        }
        self.dry.clear();
        self.past_at = 0;
        self.fresh = true;
        self.shown = 0.0;
    }
    fn update(&mut self, p: &Params) {
        for b in 0..MOST_BANDS {
            // With one band only the threshold counts.
            let offset = match (self.count, b) {
                (1, _) => 0.0,
                (2, 1) => p.get(LOW_DB + 2),
                _ => p.get(LOW_DB + b),
            };
            self.knees[b] = Knee::new(db_to_lin(p.get(THRESHOLD) + offset), p.get(KNEE));
        }
        self.split_goal = [p.get(SPLIT_LOW), p.get(SPLIT_HIGH)];
        self.listen = p.get(LISTEN) >= 0.5;
    }
    fn unchanged(&mut self, slot: usize, piece: &mut [[f32; CHUNK]; 2], n: usize) -> bool {
        match (&mut self.split, &mut self.turns) {
            (Some((design, _)), Some(turns)) => turns[slot].turn(design, piece, n),
            _ => false,
        }
    }
    fn process(&mut self, io: &mut Io) {
        let mut most = 0.0f64;
        let factor = self.factor;
        if let Some((d, _)) = &mut self.split {
            if self.fresh || (io.frame % 16 == 0 && self.split_now != self.split_goal) {
                for k in 0..2 {
                    let (now, goal) = (self.split_now[k], self.split_goal[k]);
                    self.split_now[k] = if self.fresh { goal } else { goal.clamp(now / GLIDE, now * GLIDE) };
                }
                d.set(self.count, &[self.split_now[0], self.split_now[1], 16000.0, 17600.0, 19360.0], 4, false);
            }
        }
        self.fresh = false;
        let mut split: Bands = [[[0.0; CHUNK]; 2]; BANDS];
        if let Some((d, s)) = &mut self.split {
            let n = io.len();
            let mut x = [[0.0; CHUNK]; 2];
            for i in 0..n {
                x[0][i] = io.left[i] as f64;
                x[1][i] = io.right[i] as f64;
            }
            s.run(d, &x, n, &mut split);
        }
        for i in 0..io.len() {
            let x = [io.left[i] as f64, io.right[i] as f64];
            let mut bands = [[0.0f64; 2]; MOST_BANDS];
            let sum = match &mut self.split {
                None => {
                    bands[0] = x;
                    x
                }
                Some(_) => {
                    let mut sum = [0.0; 2];
                    for b in 0..self.count {
                        bands[b] = [split[b][0][i], split[b][1][i]];
                        sum[0] += bands[b][0];
                        sum[1] += bands[b][1];
                    }
                    sum
                }
            };
            let dry = self.dry.tick(sum);
            let mut out = [0.0f64; 2];
            for c in 0..2 {
                let side = &mut self.side[c];
                let mut change = [0.0f64; over::MAX];
                let mut any = false;
                for b in 0..self.count {
                    let knee = self.knees[b];
                    let input = bands[b][c];
                    // Too quiet to reach the knee even between samples: nothing
                    // is worked out until it gets loud, then the way up hears
                    // the recent past again and is where it would have been.
                    let was_resting = side.loud[b] >= PAST;
                    side.loud[b] = if input.abs() * self.reach > knee.start { 0 } else { side.loud[b].saturating_add(1) };
                    let resting = side.loud[b] >= PAST;
                    let mut up = [0.0f64; over::MAX];
                    if resting {
                        side.past[b][self.past_at] = input;
                        continue;
                    }
                    if was_resting {
                        side.up[b].reset();
                        for k in 0..PAST {
                            side.up[b].tick(side.past[b][(self.past_at + k) % PAST], &mut up);
                            let n = up.len().min(factor);
                            side.last[b] = [up[n - 1], up[n - 2]];
                        }
                    }
                    side.past[b][self.past_at] = input;
                    side.up[b].tick(input, &mut up);
                    let [mut one, mut two] = side.last[b];
                    for j in 0..factor {
                        let now = up[j];
                        if now.abs() > knee.start || two.abs() > knee.start || one.abs() > knee.start {
                            let v = knee.smoothed(now, one, two);
                            change[j] += v;
                            any |= v != 0.0;
                            let a = one.abs();
                            if a > knee.start {
                                most = most.max(a / (a + knee.change(a)));
                            }
                        }
                        two = one;
                        one = now;
                    }
                    side.last[b] = [one, two];
                }
                side.quiet = if any { 0 } else { side.quiet.saturating_add(1) };
                let taken = if side.quiet < MEMORY { side.down.tick(&mut change) } else { 0.0 };
                out[c] = if self.listen { -taken } else { dry[c] + taken };
            }
            io.left[i] = out[0] as f32;
            io.right[i] = out[1] as f32;
            self.past_at = (self.past_at + 1) % PAST;
        }
        let now = if most > 1.0 { lin_to_db(most) } else { 0.0 };
        self.shown = now.max(self.shown - 20.0 / RATE * io.len() as f64);
        io.meters[0] = self.shown as f32;
        #[cfg(test)]
        crate::tools::reverb::space::planted::spoil(io);
    }
}

/// The largest sum of the sizes of the weights that make one oversampled value.
fn reach(factor: usize) -> f64 {
    let mut up = Upsampler::new(factor);
    let mut sums = [0.0f64; over::MAX];
    for i in 0..PAST {
        let mut out = [0.0; over::MAX];
        up.tick(if i == 0 { 1.0 } else { 0.0 }, &mut out);
        for (s, v) in sums.iter_mut().zip(out).take(factor) {
            *s += v.abs();
        }
    }
    sums.iter().fold(1.0, |a: f64, &b| a.max(b)) * 1.000001
}

fn make(params: &Params) -> Box<dyn Tool> {
    let factor = if params.get(OVERSAMPLING) >= 0.5 { 8 } else { 4 };
    let count = params.get(BANDS_CHOICE) as usize + 1;
    let split = (count > 1).then(|| {
        let design = Design::new(false);
        let signal = Signal::new(&design);
        (design, signal)
    });
    let turns = split.as_ref().map(|(design, _)| Box::new(Signal::turns(design)));
    let side = || Side {
        up: (0..count).map(|_| Upsampler::new(factor)).collect(),
        past: [[0.0; PAST]; MOST_BANDS],
        loud: [PAST; MOST_BANDS],
        last: [[0.0; 2]; MOST_BANDS],
        down: Downsampler::new(factor),
        quiet: MEMORY,
    };
    let mut t = Clip { factor, count, split, turns, split_now: [0.0; 2], split_goal: [0.0; 2], fresh: true, side: [side(), side()], dry: Delay::new(over::latency(factor)), knees: [Knee::default(); MOST_BANDS], reach: reach(factor), past_at: 0, listen: false, shown: 0.0 };
    t.update(params);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:clip",
    version: 1,
    label: "Clipper",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["shaved_db"],
    auto: Auto { level: true, default_on: false, lanes: 0 },
    make,
}];
