//! `paw:align`: lines one recording of a source up with another: polarity, a
//! delay to a fraction of a sample, and a turn of the phase that is the same at
//! every frequency. `Tools/align_search.py` finds the settings.
//!
//! Fraction of a sample: a windowed-sinc interpolator (T. Laakso, V. Välimäki,
//! M. Karjalainen and U. Laine, "Splitting the unit delay", IEEE Signal
//! Processing Magazine 13(1), 1996; J. Kaiser's window). Phase turn by θ:
//! `cos θ · x − sin θ · H{x}`, with `H` the Hilbert transform as a windowed
//! finite response of 4095 taps run as partitioned fast convolution (W.
//! Gardner, JAES 43(3), 1995), with the older partitions summed while the next
//! piece fills, so no block carries the whole work. It is accurate from about
//! 40 Hz. A whole number
//! of samples with no turn passes every sample unchanged, only later.

use crate::math::{cos, sin, sqrt, PI};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, RATE};
use crate::stft::Fft;
use crate::tools::transient::dsp::Pair;

/// Taps of the interpolator and half of them.
const TAPS: usize = 48;
const HALF: usize = TAPS / 2;
/// Positions between two samples in the interpolator's table.
const PHASES: usize = 512;
/// Half the length of the Hilbert response.
const TURN_HALF: usize = 2047;
const PART: usize = 512;
const SIZE: usize = 2 * PART;
const PARTS: usize = 8;
/// Where in a piece the older partitions are summed: the first and how many.
const SHARES: [(usize, usize); 4] = [(1, 2), (3, 2), (5, 2), (7, 1)];
/// What the phase turn adds to the delay.
const TURN_DELAY: usize = TURN_HALF + PART;

const INVERT: usize = 0;
const DELAY: usize = 1;
const ROTATE: usize = 2;
const RANGE: usize = 3;
const TURNING: usize = 4;

const CONTROLS: &[Control] = &[
    Control::switch("invert", "Flip polarity", false, "Turns the wave upside down."),
    Control::linear("delay_ms", "Delay", "ms", -50.0, 50.0, 0.0, 0.001, "Moves this track later, or earlier with a negative value, to a fraction of a sample."),
    Control::linear("rotate_deg", "Phase turn", "deg", -180.0, 180.0, 0.0, 0.1, "Turns the phase of every frequency by the same angle. Needs Phase turning on."),
    Control::choice("range", "Delay range", &["10 ms", "50 ms"], 0, "How far the delay may reach. The song is delayed to match.").structural(),
    Control::switch("turning", "Phase turning", false, "Makes the phase turn available. It adds 53 ms of delay to the song.").structural(),
];

fn bessel0(x: f64) -> f64 {
    let (mut sum, mut term) = (1.0, 1.0);
    for k in 1..32 {
        term *= (x / (2.0 * k as f64)) * (x / (2.0 * k as f64));
        sum += term;
    }
    sum
}

fn kaiser(t: f64, beta: f64) -> f64 {
    bessel0(beta * sqrt((1.0 - t * t).max(0.0))) / bessel0(beta)
}

/// The interpolator for every position between two samples. Row 0 and row
/// `PHASES` are pure delays.
fn table() -> Vec<f64> {
    let mut out = vec![0.0; (PHASES + 1) * TAPS];
    for phase in 0..=PHASES {
        let frac = phase as f64 / PHASES as f64;
        let row = &mut out[phase * TAPS..(phase + 1) * TAPS];
        let mut sum = 0.0;
        for (k, v) in row.iter_mut().enumerate() {
            // Distance from the wanted point, which lies `frac` past tap HALF.
            let d = k as f64 - HALF as f64 - frac;
            let x = if d.abs() < 1e-12 { 1.0 } else { sin(PI * d) / (PI * d) };
            *v = if phase % PHASES == 0 && d.abs() > 0.5 { 0.0 } else { x * kaiser(d / (HALF as f64 + 1.0), 8.0) };
            sum += *v;
        }
        row.iter_mut().for_each(|v| *v /= sum);
    }
    out
}

/// The Hilbert transform as a running partitioned convolution. Both sides go
/// through one complex transform: left as the real part, right as the imaginary.
struct Turn {
    fft: Fft,
    /// Spectrum of each partition of the response.
    taps: Vec<[[f64; SIZE]; 2]>,
    /// Spectra of the last input pieces, newest at `head`.
    past: Vec<[[f64; SIZE]; 2]>,
    head: usize,
    input: [[f64; SIZE]; 2],
    /// What the pieces already heard give to the next one.
    tail: [[f64; SIZE]; 2],
    /// The transform of the previous piece, played while this one fills.
    output: [[f64; PART]; 2],
    re: [f64; SIZE],
    im: [f64; SIZE],
    /// Pieces since the last sound.
    silent: usize,
}

impl Turn {
    fn new() -> Box<Turn> {
        let fft = Fft::new(SIZE);
        let taps = (0..PARTS)
            .map(|p| {
                let (mut re, mut im) = ([0.0; SIZE], [0.0; SIZE]);
                for i in 0..PART {
                    let n = (p * PART + i) as i64 - TURN_HALF as i64;
                    if n.abs() <= TURN_HALF as i64 && n % 2 != 0 {
                        re[i] = 2.0 / (PI * n as f64) * kaiser(n as f64 / (TURN_HALF as f64 + 1.0), 5.0);
                    }
                }
                fft.forward(&mut re, &mut im);
                [re, im]
            })
            .collect();
        Box::new(Turn { fft, taps, past: vec![[[0.0; SIZE]; 2]; PARTS], head: 0, input: [[0.0; SIZE]; 2], tail: [[0.0; SIZE]; 2], output: [[0.0; PART]; 2], re: [0.0; SIZE], im: [0.0; SIZE], silent: PARTS + 1 })
    }

    fn clear(&mut self) {
        self.past.iter_mut().for_each(|p| *p = [[0.0; SIZE]; 2]);
        self.head = 0;
        self.input = [[0.0; SIZE]; 2];
        self.tail = [[0.0; SIZE]; 2];
        self.output = [[0.0; PART]; 2];
        self.silent = PARTS + 1;
    }

    /// Adds the spectrum `x` times the partition `h` into `into`, two bins at once.
    #[inline]
    fn multiply(into: &mut [[f64; SIZE]; 2], x: &[[f64; SIZE]; 2], h: &[[f64; SIZE]; 2]) {
        let [re, im] = into;
        let both = re.chunks_exact_mut(2).zip(im.chunks_exact_mut(2));
        let heard = x[0].chunks_exact(2).zip(x[1].chunks_exact(2));
        let taps = h[0].chunks_exact(2).zip(h[1].chunks_exact(2));
        for (((re, im), (xr, xi)), (hr, hi)) in both.zip(heard).zip(taps) {
            let (xr, xi) = (Pair::new(xr[0], xr[1]), Pair::new(xi[0], xi[1]));
            let (hr, hi) = (Pair::new(hr[0], hr[1]), Pair::new(hi[0], hi[1]));
            let [a, b] = Pair::new(re[0], re[1]).add(xr.mul(hr).sub(xi.mul(hi))).get();
            let [c, d] = Pair::new(im[0], im[1]).add(xr.mul(hi).add(xi.mul(hr))).get();
            (re[0], re[1], im[0], im[1]) = (a, b, c, d);
        }
    }

    /// One share of the older partitions for the piece that is filling.
    fn gather(&mut self, share: usize) {
        if share == 0 {
            self.tail = [[0.0; SIZE]; 2];
        }
        if self.silent > PARTS {
            return;
        }
        let (first, count) = SHARES[share];
        for p in first..first + count {
            Self::multiply(&mut self.tail, &self.past[(self.head + PARTS - (p - 1)) % PARTS], &self.taps[p]);
        }
    }

    /// Takes a full piece and leaves its transform in `output`.
    fn run(&mut self) {
        let heard = self.input.iter().any(|c| c[PART..].iter().any(|&v| v != 0.0));
        self.silent = if heard { 0 } else { (self.silent + 1).min(PARTS + 1) };
        self.head = (self.head + 1) % PARTS;
        if self.silent > PARTS {
            self.past[self.head] = [[0.0; SIZE]; 2];
            self.output = [[0.0; PART]; 2];
        } else {
            self.re = self.input[0];
            self.im = self.input[1];
            self.fft.forward(&mut self.re, &mut self.im);
            self.past[self.head] = [self.re, self.im];
            Self::multiply(&mut self.tail, &self.past[self.head], &self.taps[0]);
            [self.re, self.im] = self.tail;
            // The inverse is the forward transform with the two parts swapped.
            self.fft.forward(&mut self.im, &mut self.re);
            for i in 0..PART {
                self.output[0][i] = self.re[PART + i] / SIZE as f64;
                self.output[1][i] = self.im[PART + i] / SIZE as f64;
            }
        }
        for c in &mut self.input {
            c.copy_within(PART.., 0);
        }
    }
}

struct Align {
    table: Vec<f64>,
    /// Both sides of the last samples, a ring whose length is a power of two,
    /// written twice over so that any stretch of it lies in one piece.
    line: Vec<Pair>,
    /// The interpolator in use, oldest sample first, and the fraction it is for.
    kernel: [Pair; TAPS],
    frac: f64,
    write: usize,
    /// Samples of silence taken in a row, and how many empty every line.
    quiet: usize,
    tail: usize,
    reserve: usize,
    /// Polarity in use, moving between -1 and 1, and the one asked for.
    sign: f64,
    want: f64,
    turn: Option<Box<Turn>>,
    /// The last angle in degrees with its cosine and sine.
    angle: (f64, f64, f64),
    /// The delayed direct sound, so it meets its Hilbert transform.
    wait: Vec<[f64; 2]>,
    wait_at: usize,
}

impl Align {
    /// The length of the ring.
    fn ring(&self) -> usize {
        self.line.len() / 2
    }

    /// The sound `delay` samples ago, `delay` at least `HALF` minus one.
    #[inline]
    fn read(&mut self, delay: f64) -> Pair {
        let mask = self.ring() - 1;
        // Tap HALF + frac of the row sits `delay` samples behind the newest.
        let whole = delay as usize;
        let frac = delay - whole as f64;
        let newest = self.write.wrapping_sub(1);
        if frac == 0.0 {
            return self.line[newest.wrapping_sub(whole) & mask];
        }
        if frac != self.frac {
            // While the delay rests, the filter is worked out once.
            self.frac = frac;
            let at = frac * PHASES as f64;
            let phase = (at as usize).min(PHASES - 1);
            let mix = at - phase as f64;
            let rows = &self.table[phase * TAPS..(phase + 2) * TAPS];
            for k in 0..TAPS {
                self.kernel[TAPS - 1 - k] = Pair::splat(rows[k] + mix * (rows[TAPS + k] - rows[k]));
            }
        }
        let start = newest.wrapping_sub(whole).wrapping_add(HALF + 1).wrapping_sub(TAPS) & mask;
        // Four running sums, so each addition need not wait for the last.
        let mut sum = [Pair::splat(0.0); 4];
        for (h, x) in self.kernel.chunks_exact(4).zip(self.line[start..start + TAPS].chunks_exact(4)) {
            for i in 0..4 {
                sum[i] = sum[i].add(h[i].mul(x[i]));
            }
        }
        sum[0].add(sum[1]).add(sum[2].add(sum[3]))
    }
}

impl Tool for Align {
    fn latency(&self) -> usize {
        self.reserve + HALF + if self.turn.is_some() { TURN_DELAY } else { 0 }
    }

    fn settled(&self) -> bool {
        self.sign != 0.0 && self.quiet >= self.tail && self.sign == self.want
    }

    fn reset(&mut self) {
        self.line.fill(Pair::splat(0.0));
        self.write = 0;
        self.quiet = self.tail;
        self.sign = 0.0;
        if let Some(t) = &mut self.turn {
            t.clear();
        }
        self.wait.fill([0.0; 2]);
        self.wait_at = 0;
    }

    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let silent = io.left.iter().chain(io.right.iter()).all(|&v| v == 0.0);
        let want_sign = if io.params.get(INVERT) >= 0.5 { -1.0 } else { 1.0 };
        if self.sign == 0.0 {
            self.sign = want_sign;
        }
        self.want = want_sign;
        // Nothing but silence in every line: only the positions move.
        if silent && self.quiet >= self.tail {
            self.write = (self.write + n) & (self.ring() - 1);
            self.sign = want_sign;
            return;
        }
        let limit = self.reserve as f64;
        for i in 0..n {
            let x = [io.left[i] as f64, io.right[i] as f64];
            self.quiet = if x == [0.0; 2] { (self.quiet + 1).min(self.tail) } else { 0 };
            let (at, ring) = (self.write, self.ring());
            self.line[at] = Pair::new(x[0], x[1]);
            self.line[at + ring] = Pair::new(x[0], x[1]);
            self.write = (at + 1) & (ring - 1);
            let ms = io.ramp(DELAY, i);
            let delay = (ms * RATE * 1e-3).clamp(-limit, limit) + limit + HALF as f64;
            let mut y = self.read(delay).get();
            if let Some(turn) = &mut self.turn {
                let k = (io.frame + i as i64).rem_euclid(PART as i64) as usize;
                turn.input[0][PART + k] = y[0];
                turn.input[1][PART + k] = y[1];
                let turned = [turn.output[0][k], turn.output[1][k]];
                if k == PART - 1 {
                    turn.run();
                } else if k % (PART / SHARES.len()) == PART / SHARES.len() / 2 {
                    turn.gather(k / (PART / SHARES.len()));
                }
                // The direct sound waits as long as the transform takes.
                let held = self.wait[self.wait_at];
                self.wait[self.wait_at] = y;
                self.wait_at = (self.wait_at + 1) % TURN_DELAY;
                let angle = io.ramp(ROTATE, i);
                y = if angle == 0.0 {
                    held
                } else {
                    if angle != self.angle.0 {
                        let a = angle * PI / 180.0;
                        self.angle = (angle, cos(a), sin(a));
                    }
                    let (_, c, s) = self.angle;
                    [c * held[0] - s * turned[0], c * held[1] - s * turned[1]]
                };
            }
            if self.sign != want_sign {
                // Over 10 ms, so a change while playing does not click.
                self.sign = if want_sign > 0.0 { (self.sign + 1.0 / 240.0).min(1.0) } else { (self.sign - 1.0 / 240.0).max(-1.0) };
                if self.sign == 0.0 {
                    self.sign = want_sign * 1.0 / 240.0;
                }
            }
            io.left[i] = (y[0] * self.sign) as f32;
            io.right[i] = (y[1] * self.sign) as f32;
        }
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let reserve: usize = if params.get(RANGE) >= 0.5 { 2400 } else { 480 };
    let turn = (params.get(TURNING) >= 0.5).then(Turn::new);
    let length = (2 * reserve + TAPS + 2).next_power_of_two();
    let tail = length + if turn.is_some() { TURN_DELAY + (PARTS + 2) * PART } else { 0 };
    let wait = vec![[0.0; 2]; if turn.is_some() { TURN_DELAY } else { 0 }];
    Box::new(Align { table: table(), line: vec![Pair::splat(0.0); 2 * length], kernel: [Pair::splat(0.0); TAPS], frac: -1.0, write: 0, quiet: tail, tail, reserve, sign: 0.0, want: 1.0, turn, angle: (0.0, 1.0, 0.0), wait, wait_at: 0 })
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:align",
    version: 1,
    label: "Align",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &[],
    auto: Auto::NONE,
    make,
}];
