//! The circuit behind `paw:amp`: gain stages with grid bias shift, a passive
//! tone network solved node by node, a power stage that sags, the load of a
//! speaker and the cabinet around it. All values and responses are pawmusic's
//! own. The nonlinear part runs oversampled with antiderivative anti-aliasing
//! (Parker, Zavalishin and Le Bivic, DAFx 2016); one-pole filters are the
//! trapezoidal form (Zavalishin, "The Art of VA Filter Design"); biquads are
//! from the Audio EQ Cookbook of R. Bristow-Johnson.

use super::drive::over::{latency, Downsampler, Lane, Upsampler, F2, MAX};
use crate::math::{cos, db_to_lin, exp, pow, sin, tan, PI};
use crate::tool::RATE;

/// Longest reflection inside a cabinet, in samples.
const ROOM: usize = 256;
/// Delay line for the clean low end of a bass voicing.
const LOWS: usize = 128;
const STAGES: usize = 4;
const PEAKS: usize = 14;
const CAB_FADE: f64 = 480.0;

#[derive(Clone, Copy)]
pub struct StageSpec {
    /// Gain into the stage with the gain knob at 0 and at 10, dB.
    pub gain_db: (f64, f64),
    /// How soon each side of the curve saturates (1 / level it tends to).
    pub side: (f64, f64),
    /// Operating point off centre.
    pub bias: f64,
    /// Level where the grid starts to conduct and how far that moves the bias.
    pub grid: f64,
    pub blocking: f64,
    /// Cathode bypass: below this frequency the stage has `cathode_db` less gain.
    pub cathode_hz: f64,
    pub cathode_db: f64,
    /// Coupling capacitor and stray capacitance after the stage.
    pub coupling_hz: f64,
    pub miller_hz: f64,
}

#[derive(Clone, Copy)]
pub struct StackSpec {
    pub slope: f64,
    pub treble_cap: f64,
    pub bass_cap: f64,
    pub mid_cap: f64,
    pub treble_pot: f64,
    pub bass_pot: f64,
    pub mid_pot: f64,
}

#[derive(Clone, Copy)]
pub struct PowerSpec {
    pub drive_db: f64,
    /// Share of the headroom the supply loses at full output.
    pub sag: f64,
    pub attack_ms: f64,
    pub release_ms: f64,
    /// Presence at 5: lift above `presence_hz`, dB.
    pub presence_hz: f64,
}

#[derive(Clone, Copy)]
pub enum Band {
    High(f64, f64),
    Low(f64, f64),
    Peak(f64, f64, f64),
    Shelf(f64, f64),
    LowShelf(f64, f64),
}

#[derive(Clone, Copy)]
pub struct Voicing {
    pub name: &'static str,
    pub input_hz: f64,
    /// Treble kept ahead of the first stage: above this the sound passes, below it loses `bright_db`.
    pub bright_hz: f64,
    pub bright_db: f64,
    pub stages: &'static [StageSpec],
    /// The tone network sits after this many stages; `None` uses shelves instead.
    pub stack: Option<(usize, StackSpec)>,
    pub stack_makeup_db: f64,
    pub power: PowerSpec,
    /// Speaker impedance as the power stage sees it.
    pub load: &'static [Band],
    pub cabinet: &'static [Band],
    pub reflections: &'static [(usize, f64)],
    /// Below this the sound skips the gain stages and stays clean; 0 is off.
    pub clean_low_hz: f64,
    pub clean_low_db: f64,
    pub trim_db: f64,
}

/// Knob positions, each 0 to 10.
#[derive(Clone, Copy, PartialEq)]
pub struct Knobs {
    pub gain: f64,
    pub bass: f64,
    pub middle: f64,
    pub treble: f64,
    pub presence: f64,
}

impl Default for Knobs {
    fn default() -> Knobs {
        Knobs { gain: 5.0, bass: 5.0, middle: 5.0, treble: 5.0, presence: 5.0 }
    }
}

#[derive(Clone, Copy)]
struct Pole {
    g: f64,
    s: F2,
}

impl Pole {
    fn new(hz: f64, rate: f64) -> Pole {
        let g = tan(PI * hz.min(rate * 0.45) / rate);
        Pole { g: g / (1.0 + g), s: F2::splat(0.0) }
    }
    #[inline(always)]
    fn low(&mut self, x: F2) -> F2 {
        let v = (x - self.s).times(self.g);
        let y = v + self.s;
        self.s = (y + v).flush();
        y
    }
    #[inline(always)]
    fn high(&mut self, x: F2) -> F2 {
        x - self.low(x)
    }
}

#[derive(Clone, Copy)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
    s1: F2,
    s2: F2,
}

impl Biquad {
    fn new(band: Band) -> Biquad {
        let (hz, q) = match band {
            Band::High(hz, q) | Band::Low(hz, q) | Band::Peak(hz, q, _) => (hz, q),
            Band::Shelf(hz, _) | Band::LowShelf(hz, _) => (hz, core::f64::consts::FRAC_1_SQRT_2),
        };
        let w = 2.0 * PI * hz / RATE;
        let (c, alpha) = (cos(w), sin(w) / (2.0 * q));
        let (b0, b1, b2, a0, a1, a2) = match band {
            Band::High(..) => ((1.0 + c) / 2.0, -(1.0 + c), (1.0 + c) / 2.0, 1.0 + alpha, -2.0 * c, 1.0 - alpha),
            Band::Low(..) => ((1.0 - c) / 2.0, 1.0 - c, (1.0 - c) / 2.0, 1.0 + alpha, -2.0 * c, 1.0 - alpha),
            Band::Peak(_, _, db) => {
                let a = pow(10.0, db / 40.0);
                (1.0 + alpha * a, -2.0 * c, 1.0 - alpha * a, 1.0 + alpha / a, -2.0 * c, 1.0 - alpha / a)
            }
            Band::Shelf(_, db) | Band::LowShelf(_, db) => {
                let a = pow(10.0, db / 40.0);
                let k = 2.0 * a.sqrt() * alpha;
                let c = if matches!(band, Band::Shelf(..)) { c } else { -c };
                let sign = if matches!(band, Band::Shelf(..)) { 1.0 } else { -1.0 };
                (
                    a * ((a + 1.0) + (a - 1.0) * c + k),
                    sign * -2.0 * a * ((a - 1.0) + (a + 1.0) * c),
                    a * ((a + 1.0) + (a - 1.0) * c - k),
                    (a + 1.0) - (a - 1.0) * c + k,
                    sign * 2.0 * ((a - 1.0) - (a + 1.0) * c),
                    (a + 1.0) - (a - 1.0) * c - k,
                )
            }
        };
        Biquad { b: [b0 / a0, b1 / a0, b2 / a0], a: [a1 / a0, a2 / a0], s1: F2::splat(0.0), s2: F2::splat(0.0) }
    }
    /// New response, same state.
    fn retune(&mut self, band: Band) {
        let new = Biquad::new(band);
        self.b = new.b;
        self.a = new.a;
    }
    #[inline(always)]
    fn run(&mut self, x: F2) -> F2 {
        let y = x.times(self.b[0]) + self.s1;
        self.s1 = (x.times(self.b[1]) - y.times(self.a[0]) + self.s2).flush();
        self.s2 = (x.times(self.b[2]) - y.times(self.a[1])).flush();
        y
    }
    fn clear(&mut self) {
        self.s1 = F2::splat(0.0);
        self.s2 = F2::splat(0.0);
    }
}

/// One saturating curve, `x / sqrt(1 + (a x)^2)` with its own `a` on each
/// side, anti-aliased by the area under it.
#[derive(Clone, Copy)]
struct Curve {
    last: F2,
    root: F2,
}

impl Curve {
    fn at(rest: f64, side: (f64, f64)) -> Curve {
        let a = if rest >= 0.0 { side.0 } else { side.1 };
        let w = a * rest;
        Curve { last: F2::splat(rest), root: F2::splat((w * w + 1.0).sqrt()) }
    }
    #[inline(always)]
    fn run(&mut self, x: F2, side: (f64, f64)) -> F2 {
        let w = x * x.pick(0.0, F2::splat(side.0), F2::splat(side.1));
        let root = (w * w + F2::splat(1.0)).sqrt();
        let mut y = (x + self.last) / (root + self.root);
        let across = x * self.last;
        if across.any_below(0.0) {
            let area = x * x / (root + F2::splat(1.0));
            let was = self.last * self.last / (self.root + F2::splat(1.0));
            y = across.pick(0.0, y, (area - was) / (x - self.last));
        }
        self.last = x;
        self.root = root;
        y
    }
}

#[derive(Clone, Copy)]
struct Stage {
    spec: StageSpec,
    gain: f64,
    cathode: Pole,
    cathode_cut: f64,
    charge: f64,
    leak: f64,
    cap: F2,
    curve: Curve,
    rest: f64,
    coupling: Pole,
    miller: Pole,
}

impl Stage {
    fn new(spec: StageSpec, rate: f64) -> Stage {
        let curve = Curve::at(spec.bias, spec.side);
        let a = if spec.bias >= 0.0 { spec.side.0 } else { spec.side.1 };
        let w = a * spec.bias;
        Stage {
            spec,
            gain: 1.0,
            cathode: Pole::new(spec.cathode_hz, rate),
            cathode_cut: 1.0 - db_to_lin(-spec.cathode_db),
            charge: 1.0 - exp(-1.0 / (0.0012 * rate)),
            leak: 1.0 - exp(-1.0 / (0.045 * rate)),
            cap: F2::splat(0.0),
            curve,
            rest: spec.bias / (w * w + 1.0).sqrt(),
            coupling: Pole::new(spec.coupling_hz, rate),
            miller: Pole::new(spec.miller_hz, rate),
        }
    }
    fn reset(&mut self) {
        self.cathode.s = F2::splat(0.0);
        self.cap = F2::splat(0.0);
        self.curve = Curve::at(self.spec.bias, self.spec.side);
        self.coupling.s = F2::splat(0.0);
        self.miller.s = F2::splat(0.0);
    }
    /// An inverting stage: what goes up at the grid comes down at the plate.
    #[inline(always)]
    fn run(&mut self, x: F2) -> F2 {
        let x = x.times(self.gain);
        let x = x - self.cathode.low(x).times(self.cathode_cut);
        let v = x - self.cap;
        let over = v - F2::splat(self.spec.grid);
        let conducting = over.pick(0.0, over, F2::splat(0.0));
        self.cap = (self.cap + conducting.times(self.charge * self.spec.blocking) - self.cap.times(self.leak)).flush();
        let y = self.curve.run(v + F2::splat(self.spec.bias), self.spec.side) - F2::splat(self.rest);
        self.miller.low(self.coupling.high(F2::splat(0.0) - y))
    }
}

/// The passive treble, bass and middle network as a circuit: six nodes, three
/// capacitors stepped by the trapezoidal rule, so the controls pull on each
/// other as the parts would.
#[derive(Clone, Copy)]
struct Stack {
    spec: StackSpec,
    /// Voltage at nodes A, T, O, B, M for unit current into A, T, B, M.
    solve: [[f64; 4]; 5],
    g: [f64; 3],
    g4: f64,
    s: [F2; 3],
}

impl Stack {
    fn new(spec: StackSpec, rate: f64) -> Stack {
        let step = 1.0 / rate;
        let mut s = Stack { spec, solve: [[0.0; 4]; 5], g: [0.0; 3], g4: 1.0 / spec.slope, s: [F2::splat(0.0); 3] };
        s.g = [2.0 * spec.treble_cap / step, 2.0 * spec.bass_cap / step, 2.0 * spec.mid_cap / step];
        s.set(0.5, 0.5, 0.5);
        s
    }
    fn set(&mut self, treble: f64, bass: f64, middle: f64) {
        const A: usize = 0;
        const T: usize = 1;
        const O: usize = 2;
        const B: usize = 3;
        const C: usize = 4;
        const M: usize = 5;
        let mut m = [[0.0f64; 10]; 6];
        let mut tie = |a: usize, b: Option<usize>, g: f64| {
            m[a][a] += g;
            if let Some(b) = b {
                m[b][b] += g;
                m[a][b] -= g;
                m[b][a] -= g;
            }
        };
        let r = |ohm: f64| 1.0 / ohm.max(25.0);
        let low = (exp(3.4 * bass) - 1.0) / (exp(3.4) - 1.0);
        tie(A, None, self.g4);
        tie(T, None, self.g[0]);
        tie(A, Some(B), self.g[1]);
        tie(A, Some(M), self.g[2]);
        tie(T, Some(O), r((1.0 - treble) * self.spec.treble_pot));
        tie(O, Some(B), r(treble * self.spec.treble_pot));
        tie(B, Some(C), r(low * self.spec.bass_pot));
        tie(C, Some(M), r((1.0 - middle) * self.spec.mid_pot));
        tie(M, None, r(middle * self.spec.mid_pot));
        tie(O, None, 1.0 / 1.0e6);
        for (k, node) in [A, T, B, M].into_iter().enumerate() {
            m[node][6 + k] = 1.0;
        }
        for col in 0..6 {
            let pivot = m[col][col];
            for v in m[col].iter_mut() {
                *v /= pivot;
            }
            let row = m[col];
            for (i, other) in m.iter_mut().enumerate() {
                if i != col {
                    let f = other[col];
                    for (v, p) in other.iter_mut().zip(row) {
                        *v -= f * p;
                    }
                }
            }
        }
        for (out, node) in [A, T, O, B, M].into_iter().enumerate() {
            self.solve[out].copy_from_slice(&m[node][6..]);
        }
    }
    #[inline(always)]
    fn run(&mut self, x: F2) -> F2 {
        let [s1, s2, s3] = self.s;
        let into = [x.times(self.g4) + s2 + s3, x.times(self.g[0]) - s1, F2::splat(0.0) - s2, F2::splat(0.0) - s3];
        let node = |row: &[f64; 4]| into[0].times(row[0]) + into[1].times(row[1]) + into[2].times(row[2]) + into[3].times(row[3]);
        let [a, t, o, b, m] = [node(&self.solve[0]), node(&self.solve[1]), node(&self.solve[2]), node(&self.solve[3]), node(&self.solve[4])];
        self.s[0] = ((x - t).times(2.0 * self.g[0]) - s1).flush();
        self.s[1] = ((a - b).times(2.0 * self.g[1]) - s2).flush();
        self.s[2] = ((a - m).times(2.0 * self.g[2]) - s3).flush();
        o
    }
    fn reset(&mut self) {
        self.s = [F2::splat(0.0); 3];
    }
}

pub struct Amp {
    pub voicing: Voicing,
    factor: usize,
    input: Pole,
    bright: Pole,
    output: Pole,
    up: Upsampler<F2>,
    down: Downsampler<F2>,
    stages: [Stage; STAGES],
    used: usize,
    stack: Option<(usize, Stack)>,
    presence: Pole,
    presence_gain: f64,
    power_gain: f64,
    power: Curve,
    env: F2,
    attack: f64,
    release: f64,
    tone: [Biquad; 3],
    /// The same knobs on the clean low end, which skips the driven path.
    clean_tone: [Biquad; 3],
    /// Treble, bass and middle the tone filters are set to.
    toned: [f64; 3],
    load: [Biquad; PEAKS],
    loads: usize,
    cab: [Biquad; PEAKS],
    cabs: usize,
    cone: [Pole; 2],
    room: [F2; ROOM],
    at: usize,
    split: [Pole; 2],
    lows: [Pole; 2],
    held: [F2; LOWS],
    held_at: usize,
    /// How much of the cabinet is heard, and where that is going.
    cab_mix: f64,
    cab_goal: f64,
    makeup: f64,
    trim: f64,
    clean_gain: f64,
}

const POWER_SIDE: (f64, f64) = (1.0, 0.92);

impl Amp {
    pub fn new(voicing: Voicing, factor: usize) -> Amp {
        Amp::build(voicing, factor, Upsampler::new(factor), Downsampler::new(factor))
    }

    /// Another voicing from silence, asking for no memory.
    pub fn revoice(&mut self, voicing: Voicing) {
        let (mut up, mut down) = (self.up.clone(), self.down.clone());
        up.reset();
        down.reset();
        *self = Amp::build(voicing, self.factor, up, down);
    }

    fn build(voicing: Voicing, factor: usize, up: Upsampler<F2>, down: Downsampler<F2>) -> Amp {
        let rate = RATE * factor as f64;
        let still = Stage::new(voicing.stages[0], rate);
        let mut stages = [still; STAGES];
        for (k, s) in voicing.stages.iter().enumerate() {
            stages[k] = Stage::new(*s, rate);
        }
        let flat = Biquad::new(Band::Peak(1000.0, 1.0, 0.0));
        let mut load = [flat; PEAKS];
        for (k, b) in voicing.load.iter().enumerate() {
            load[k] = Biquad::new(*b);
        }
        let mut cab = [flat; PEAKS];
        for (k, b) in voicing.cabinet.iter().enumerate() {
            cab[k] = Biquad::new(*b);
        }
        let split = Pole::new(voicing.clean_low_hz.max(20.0), RATE);
        let mut amp = Amp {
            voicing,
            factor,
            input: Pole::new(voicing.input_hz, RATE),
            bright: Pole::new(voicing.bright_hz, RATE),
            output: Pole::new(18.0, RATE),
            up,
            down,
            stages,
            used: voicing.stages.len(),
            stack: voicing.stack.map(|(after, s)| (after, Stack::new(s, rate))),
            presence: Pole::new(voicing.power.presence_hz, rate),
            presence_gain: 1.0,
            power_gain: db_to_lin(voicing.power.drive_db),
            power: Curve::at(0.0, POWER_SIDE),
            env: F2::splat(0.0),
            attack: 1.0 - exp(-1.0 / (voicing.power.attack_ms * 1e-3 * rate)),
            release: 1.0 - exp(-1.0 / (voicing.power.release_ms * 1e-3 * rate)),
            tone: [flat; 3],
            clean_tone: [flat; 3],
            toned: [f64::NAN; 3],
            load,
            loads: voicing.load.len(),
            cab,
            cabs: voicing.cabinet.len(),
            cone: [Pole::new(160.0, RATE); 2],
            room: [F2::splat(0.0); ROOM],
            at: 0,
            split: [split; 2],
            lows: [split; 2],
            held: [F2::splat(0.0); LOWS],
            held_at: 0,
            cab_mix: 1.0,
            cab_goal: 1.0,
            makeup: db_to_lin(voicing.stack_makeup_db),
            // Every stage inverts; an odd number of them is turned back over.
            trim: db_to_lin(voicing.trim_db) * if voicing.stages.len() % 2 == 0 { 1.0 } else { -1.0 },
            // Every stage inverts; a two-pole split adds back flat with one side turned over.
            clean_gain: db_to_lin(voicing.clean_low_db) * if voicing.stages.len() % 2 == 0 { -1.0 } else { 1.0 },
        };
        amp.set(Knobs::default());
        amp
    }

    pub fn latency(&self) -> usize {
        latency(self.factor)
    }

    /// Takes the cabinet out or puts it back, over 10 ms unless `at_once`.
    pub fn cabinet(&mut self, on: bool, at_once: bool) {
        self.cab_goal = if on { 1.0 } else { 0.0 };
        if at_once {
            self.cab_mix = self.cab_goal;
        }
    }

    pub fn set(&mut self, k: Knobs) {
        let at = (k.gain * 0.1).clamp(0.0, 1.0);
        for i in 0..self.used {
            let (low, high) = self.stages[i].spec.gain_db;
            self.stages[i].gain = db_to_lin(low + (high - low) * at);
        }
        let toned = [k.treble, k.bass, k.middle];
        if toned != self.toned {
            self.toned = toned;
            match &mut self.stack {
                Some((_, stack)) => stack.set(k.treble * 0.1, k.bass * 0.1, 0.05 + 0.95 * k.middle * 0.1),
                None => {
                    let bands = [Band::LowShelf(90.0, (k.bass - 5.0) * 2.4), Band::Peak(550.0, 0.8, (k.middle - 5.0) * 2.4), Band::Shelf(2800.0, (k.treble - 5.0) * 2.4)];
                    for (i, band) in bands.into_iter().enumerate() {
                        self.tone[i].retune(band);
                        self.clean_tone[i].retune(band);
                    }
                }
            }
        }
        self.presence_gain = db_to_lin((k.presence - 2.5) * 1.4);
    }

    pub fn reset(&mut self) {
        self.input.s = F2::splat(0.0);
        self.bright.s = F2::splat(0.0);
        self.output.s = F2::splat(0.0);
        self.up.reset();
        self.down.reset();
        for s in &mut self.stages {
            s.reset();
        }
        if let Some((_, s)) = &mut self.stack {
            s.reset();
        }
        self.presence.s = F2::splat(0.0);
        self.power = Curve::at(0.0, POWER_SIDE);
        self.env = F2::splat(0.0);
        self.tone.iter_mut().chain(self.clean_tone.iter_mut()).chain(self.load.iter_mut()).chain(self.cab.iter_mut()).for_each(Biquad::clear);
        for p in self.cone.iter_mut().chain(self.split.iter_mut()).chain(self.lows.iter_mut()) {
            p.s = F2::splat(0.0);
        }
        self.room = [F2::splat(0.0); ROOM];
        self.held = [F2::splat(0.0); LOWS];
        self.at = 0;
        self.held_at = 0;
    }

    fn clear_cabinet(&mut self) {
        self.cab.iter_mut().for_each(Biquad::clear);
        self.cone.iter_mut().for_each(|p| p.s = F2::splat(0.0));
        self.room = [F2::splat(0.0); ROOM];
        self.at = 0;
    }

    /// One sample of both channels at 48 kHz.
    #[inline]
    pub fn tick(&mut self, x: F2) -> F2 {
        let mut x = self.input.high(x);
        let clean = if self.voicing.clean_low_hz > 0.0 {
            let once = self.lows[0].low(x);
            let low = self.lows[1].low(once);
            let once = self.split[0].high(x);
            x = self.split[1].high(once);
            let out = self.held[self.held_at];
            self.held[self.held_at] = low;
            self.held_at = (self.held_at + 1) % latency(self.factor);
            let mut out = out.times(self.clean_gain);
            for b in &mut self.clean_tone {
                out = b.run(out);
            }
            out
        } else {
            F2::splat(0.0)
        };
        if self.voicing.bright_db != 0.0 {
            x = x - self.bright.low(x).times(1.0 - db_to_lin(-self.voicing.bright_db));
        }
        let mut high = [F2::splat(0.0); MAX];
        self.up.tick(x, &mut high);
        let p = self.voicing.power;
        for v in high.iter_mut().take(self.factor) {
            let mut y = *v;
            for i in 0..self.used {
                if let Some((after, stack)) = &mut self.stack {
                    if *after == i {
                        y = stack.run(y).times(self.makeup);
                    }
                }
                y = self.stages[i].run(y);
            }
            if let Some((after, stack)) = &mut self.stack {
                if *after == self.used {
                    y = stack.run(y).times(self.makeup);
                }
            }
            let lifted = y + self.presence.high(y).times(self.presence_gain - 1.0);
            let loss = self.env.times(p.sag);
            let head = F2::splat(1.0) - loss.min(F2::splat(p.sag));
            let out = self.power.run(lifted.times(self.power_gain) / head, POWER_SIDE) * head;
            let size = out.abs();
            let rise = size - self.env;
            let c = rise.pick(0.0, F2::splat(self.attack), F2::splat(self.release));
            self.env = (self.env + rise * c).flush();
            *v = out;
        }
        let mut y = self.down.tick(&mut high);
        if self.stack.is_none() {
            for b in &mut self.tone {
                y = b.run(y);
            }
        }
        for b in self.load.iter_mut().take(self.loads) {
            y = b.run(y);
        }
        y = y + clean;
        if self.cab_mix != self.cab_goal {
            let step = 1.0 / CAB_FADE;
            self.cab_mix = if self.cab_goal > self.cab_mix { (self.cab_mix + step).min(1.0) } else { (self.cab_mix - step).max(0.0) };
            if self.cab_mix == 0.0 {
                self.clear_cabinet();
            }
        }
        if self.cab_mix > 0.0 {
            let direct = y;
            // The cone runs out of travel at the bottom before anywhere else.
            let once = self.cone[0].low(y);
            let low = self.cone[1].low(once);
            let w = low.times(1.4);
            y = y + low / (w * w + F2::splat(1.0)).sqrt() - low;
            self.room[self.at] = y;
            let mut heard = y;
            for &(late, level) in self.voicing.reflections {
                heard = heard + self.room[(self.at + ROOM - late) % ROOM].times(level);
            }
            self.at = (self.at + 1) % ROOM;
            y = heard;
            for b in self.cab.iter_mut().take(self.cabs) {
                y = b.run(y);
            }
            if self.cab_mix < 1.0 {
                y = direct + (y - direct).times(self.cab_mix);
            }
        }
        let out = self.output.high(y).times(self.trim);
        // Filters can idle far below hearing for ever; silence has to come out as silence.
        out.abs().pick(1e-20, out, F2::splat(0.0))
    }
}

const fn stage(gain_db: (f64, f64), side: (f64, f64), bias: f64, grid: f64, blocking: f64, cathode: (f64, f64), coupling_hz: f64, miller_hz: f64) -> StageSpec {
    StageSpec { gain_db, side, bias, grid, blocking, cathode_hz: cathode.0, cathode_db: cathode.1, coupling_hz, miller_hz }
}

const fn network(slope: f64, treble_cap: f64, bass_cap: f64, mid_cap: f64, treble_pot: f64, mid_pot: f64) -> StackSpec {
    StackSpec { slope, treble_cap, bass_cap, mid_cap, treble_pot, bass_pot: 1.0e6, mid_pot }
}

use Band::{High, Low, Peak, Shelf};

const GUITAR_LOAD: &[Band] = &[Peak(105.0, 2.2, 3.5), Shelf(2600.0, 2.5)];
const BASS_LOAD: &[Band] = &[Peak(62.0, 2.0, 2.5), Shelf(2200.0, 1.5)];

/// One twelve-inch speaker in an open box.
const OPEN: &[Band] = &[High(92.0, 0.95), Peak(135.0, 1.4, 2.5), Peak(480.0, 0.9, -2.5), Peak(1250.0, 1.6, -1.5), Peak(2350.0, 1.8, 4.0), Peak(3500.0, 3.5, 2.5), Peak(4400.0, 7.0, -6.0), Low(5900.0, 0.54), Low(5900.0, 1.31)];
/// Four twelve-inch speakers in a closed box, the microphone off the centre.
const CLOSED: &[Band] = &[High(78.0, 1.05), Peak(112.0, 1.8, 4.0), Peak(420.0, 1.2, -3.5), Peak(950.0, 1.6, 1.0), Peak(1750.0, 2.2, 2.5), Peak(2550.0, 2.5, 4.0), Peak(3250.0, 6.0, -5.0), Peak(3900.0, 4.0, 3.0), Low(5000.0, 0.54), Low(5000.0, 1.31), Low(7200.0, 0.71)];
/// One fifteen-inch bass speaker in a ported box.
const FIFTEEN: &[Band] = &[High(42.0, 1.2), Peak(75.0, 1.2, 2.5), Peak(350.0, 0.9, -2.0), Peak(1500.0, 1.2, 2.0), Low(3200.0, 0.54), Low(3200.0, 1.31)];
/// Four ten-inch bass speakers.
const TENS: &[Band] = &[High(48.0, 1.1), Peak(105.0, 1.4, 2.0), Peak(450.0, 1.0, -2.5), Peak(2400.0, 1.3, 3.5), Peak(3600.0, 5.0, -4.0), Low(5200.0, 0.54), Low(5200.0, 1.31)];

const OPEN_ECHOES: &[(usize, f64)] = &[(23, -0.2), (58, 0.12), (139, -0.06)];
const CLOSED_ECHOES: &[(usize, f64)] = &[(31, 0.2), (77, -0.11), (163, 0.05)];
const BASS_ECHOES: &[(usize, f64)] = &[(67, 0.12), (181, -0.07)];

pub const CLEAN_GLASS: Voicing = Voicing {
    name: "clean-a",
    input_hz: 30.0,
    bright_hz: 900.0,
    bright_db: 3.0,
    stages: &[
        stage((-10.0, 20.0), (0.75, 0.55), 0.08, 0.9, 0.4, (160.0, 3.0), 12.0, 15000.0),
        stage((0.0, 6.0), (0.8, 0.6), -0.1, 0.9, 0.4, (90.0, 2.0), 35.0, 12000.0),
    ],
    stack: Some((1, network(100e3, 250e-12, 100e-9, 47e-9, 250e3, 10e3))),
    stack_makeup_db: 16.0,
    power: PowerSpec { drive_db: -3.0, sag: 0.22, attack_ms: 6.0, release_ms: 120.0, presence_hz: 3000.0 },
    load: GUITAR_LOAD,
    cabinet: OPEN,
    reflections: OPEN_ECHOES,
    clean_low_hz: 0.0,
    clean_low_db: 0.0,
    trim_db: 1.0,
};

pub const CLEAN_WARM: Voicing = Voicing {
    name: "clean-b",
    input_hz: 25.0,
    bright_hz: 700.0,
    bright_db: 0.0,
    stages: &[
        stage((-8.0, 22.0), (0.9, 0.55), 0.18, 0.7, 0.6, (90.0, 2.0), 12.0, 9000.0),
        stage((0.0, 6.0), (0.85, 0.6), -0.18, 0.8, 0.5, (70.0, 2.0), 30.0, 9000.0),
    ],
    stack: Some((1, network(56e3, 500e-12, 22e-9, 22e-9, 250e3, 25e3))),
    stack_makeup_db: 13.0,
    power: PowerSpec { drive_db: -1.0, sag: 0.34, attack_ms: 10.0, release_ms: 180.0, presence_hz: 2500.0 },
    load: GUITAR_LOAD,
    cabinet: OPEN,
    reflections: OPEN_ECHOES,
    clean_low_hz: 0.0,
    clean_low_db: 0.0,
    trim_db: -9.0,
};

pub const CRUNCH_WARM: Voicing = Voicing {
    name: "crunch-a",
    input_hz: 45.0,
    bright_hz: 700.0,
    bright_db: 5.0,
    stages: &[
        stage((2.0, 30.0), (0.95, 0.6), 0.15, 0.75, 0.6, (320.0, 6.0), 40.0, 12000.0),
        stage((6.0, 14.0), (1.0, 0.7), -0.35, 0.7, 0.7, (120.0, 3.0), 25.0, 10000.0),
        stage((2.0, 6.0), (0.9, 0.8), 0.0, 0.8, 0.4, (40.0, 0.0), 15.0, 16000.0),
    ],
    stack: Some((3, network(33e3, 470e-12, 22e-9, 22e-9, 220e3, 25e3))),
    stack_makeup_db: 9.0,
    power: PowerSpec { drive_db: 2.0, sag: 0.3, attack_ms: 7.0, release_ms: 140.0, presence_hz: 2800.0 },
    load: GUITAR_LOAD,
    cabinet: CLOSED,
    reflections: CLOSED_ECHOES,
    clean_low_hz: 0.0,
    clean_low_db: 0.0,
    trim_db: -16.0,
};

pub const CRUNCH_OPEN: Voicing = Voicing {
    name: "crunch-b",
    input_hz: 35.0,
    bright_hz: 1200.0,
    bright_db: 4.0,
    stages: &[
        stage((0.0, 28.0), (0.85, 0.6), 0.1, 0.8, 0.6, (200.0, 4.0), 20.0, 14000.0),
        stage((8.0, 16.0), (1.0, 0.65), -0.3, 0.7, 0.9, (100.0, 3.0), 45.0, 9500.0),
    ],
    stack: Some((1, network(100e3, 250e-12, 100e-9, 47e-9, 250e3, 10e3))),
    stack_makeup_db: 16.0,
    power: PowerSpec { drive_db: 6.0, sag: 0.45, attack_ms: 9.0, release_ms: 170.0, presence_hz: 3200.0 },
    load: GUITAR_LOAD,
    cabinet: OPEN,
    reflections: OPEN_ECHOES,
    clean_low_hz: 0.0,
    clean_low_db: 0.0,
    trim_db: -15.0,
};

pub const HIGH_TIGHT: Voicing = Voicing {
    name: "high-a",
    input_hz: 90.0,
    bright_hz: 900.0,
    bright_db: 6.0,
    stages: &[
        stage((10.0, 32.0), (1.0, 0.7), 0.1, 0.7, 0.4, (350.0, 6.0), 60.0, 12000.0),
        stage((12.0, 22.0), (1.0, 0.7), -0.35, 0.6, 0.5, (500.0, 5.0), 180.0, 9000.0),
        stage((10.0, 18.0), (1.1, 0.8), 0.2, 0.6, 0.4, (200.0, 3.0), 90.0, 8000.0),
        stage((2.0, 6.0), (0.9, 0.85), -0.1, 0.9, 0.2, (40.0, 0.0), 20.0, 14000.0),
    ],
    stack: Some((4, network(47e3, 500e-12, 22e-9, 22e-9, 250e3, 25e3))),
    stack_makeup_db: 9.0,
    power: PowerSpec { drive_db: 0.0, sag: 0.14, attack_ms: 4.0, release_ms: 80.0, presence_hz: 3200.0 },
    load: GUITAR_LOAD,
    cabinet: CLOSED,
    reflections: CLOSED_ECHOES,
    clean_low_hz: 0.0,
    clean_low_db: 0.0,
    trim_db: -17.0,
};

pub const HIGH_THICK: Voicing = Voicing {
    name: "high-b",
    input_hz: 60.0,
    bright_hz: 700.0,
    bright_db: 4.0,
    stages: &[
        stage((8.0, 30.0), (1.0, 0.65), 0.15, 0.7, 0.6, (250.0, 5.0), 35.0, 10000.0),
        stage((12.0, 22.0), (1.0, 0.65), -0.3, 0.65, 0.7, (200.0, 4.0), 90.0, 8000.0),
        stage((10.0, 16.0), (1.0, 0.75), 0.25, 0.6, 0.6, (120.0, 3.0), 50.0, 7000.0),
    ],
    stack: Some((3, network(33e3, 470e-12, 47e-9, 22e-9, 220e3, 50e3))),
    stack_makeup_db: 9.0,
    power: PowerSpec { drive_db: 3.0, sag: 0.32, attack_ms: 8.0, release_ms: 160.0, presence_hz: 2500.0 },
    load: GUITAR_LOAD,
    cabinet: CLOSED,
    reflections: CLOSED_ECHOES,
    clean_low_hz: 0.0,
    clean_low_db: 0.0,
    trim_db: -18.0,
};

pub const BASS_ROUND: Voicing = Voicing {
    name: "bass-a",
    input_hz: 22.0,
    bright_hz: 800.0,
    bright_db: 0.0,
    stages: &[
        stage((-6.0, 24.0), (0.8, 0.6), 0.12, 0.8, 0.5, (60.0, 2.0), 8.0, 10000.0),
        stage((0.0, 6.0), (0.85, 0.65), -0.12, 0.9, 0.3, (40.0, 0.0), 12.0, 10000.0),
    ],
    stack: None,
    stack_makeup_db: 0.0,
    power: PowerSpec { drive_db: -1.0, sag: 0.24, attack_ms: 14.0, release_ms: 160.0, presence_hz: 1800.0 },
    load: BASS_LOAD,
    cabinet: FIFTEEN,
    reflections: BASS_ECHOES,
    clean_low_hz: 0.0,
    clean_low_db: 0.0,
    trim_db: -3.0,
};

pub const BASS_GRIT: Voicing = Voicing {
    name: "bass-b",
    input_hz: 25.0,
    bright_hz: 900.0,
    bright_db: 3.0,
    stages: &[
        stage((8.0, 34.0), (1.0, 0.65), 0.15, 0.7, 0.6, (250.0, 4.0), 40.0, 9000.0),
        stage((6.0, 14.0), (1.0, 0.7), -0.3, 0.7, 0.6, (120.0, 2.0), 40.0, 7000.0),
    ],
    stack: None,
    stack_makeup_db: 0.0,
    power: PowerSpec { drive_db: 2.0, sag: 0.3, attack_ms: 10.0, release_ms: 140.0, presence_hz: 2200.0 },
    load: BASS_LOAD,
    cabinet: TENS,
    reflections: BASS_ECHOES,
    clean_low_hz: 220.0,
    clean_low_db: 0.0,
    trim_db: -12.0,
};
