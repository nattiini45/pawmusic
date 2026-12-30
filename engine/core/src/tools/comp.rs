//! `paw:comp`: a compressor from upward compression and expansion to limiting,
//! with a second stage behind it, lookahead, automatic attack and release, a
//! threshold that follows the input, a key from any tracks and linked groups.
//! The method and its sources are in `dynamics.rs`.

#[path = "dynamics.rs"]
pub mod dynamics;

use dynamics::{follow_shift, gain32, settings, unit_controls, Unit, FOLLOW, LOOK_LONG, LOOK_SHORT, MAKEUP, SHARED};

use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, CHUNK};

const LOOK: usize = SHARED;
const LONG: usize = SHARED + 1;
const LISTEN: usize = SHARED + 2;

const CONTROLS: &[Control] = unit_controls![
    Control::linear("lookahead_ms", "Lookahead", "ms", 0.0, 20.0, 0.0, 0.1, "The gain moves this long before the sound. Above 2 ms needs Long lookahead."),
    Control::switch("long_lookahead", "Long lookahead", false, "Reserves 20 ms instead of 2 ms; the song is delayed to match.").structural(),
    Control::choice("listen", "Listen", &["off", "key", "removed"], 0, "Hear what the detector hears, or what is taken away. Turn auto level off to hear true levels.").fixed(),
];

/// The delay of the sound, both sides in one place and in the numbers it
/// arrives in, so it is neither widened nor narrowed on the way.
struct Delay {
    buf: Vec<[f32; 2]>,
    at: usize,
}

impl Delay {
    fn new(delay: usize) -> Delay {
        Delay { buf: vec![[0.0; 2]; (delay + 1).next_power_of_two()], at: 0 }
    }
    fn clear(&mut self) {
        self.buf.fill([0.0; 2]);
        self.at = 0;
    }
    /// Takes `left` and `right` in and hands back what was taken `delay` samples ago.
    fn run(&mut self, left: &mut [f32], right: &mut [f32], delay: usize) {
        let mask = self.buf.len() - 1;
        let back = self.buf.len() - delay;
        let buf = &mut self.buf[..];
        let mut at = self.at;
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            buf[at & mask] = [*l, *r];
            [*l, *r] = buf[(at + back) & mask];
            at += 1;
        }
        self.at = at & mask;
    }
}

struct Comp {
    unit: Unit,
    delay: Delay,
    reserve: usize,
    /// Samples in a row without sound or key.
    silent: u32,
    /// The last piece was passed over: nothing in and nothing left over.
    resting: bool,
    /// Version 2: what is worked out once for a piece is worked out on the
    /// song's grid only, so the host's blocks change nothing.
    gridded: bool,
}

impl Tool for Comp {
    fn latency(&self) -> usize {
        self.reserve
    }
    fn build_up(&self) -> usize {
        // Long enough for a fresh detector to reach the level it would hold.
        (crate::tool::RATE / 2.0) as usize
    }
    fn reset(&mut self) {
        self.unit.clear();
        self.silent = 0;
        self.resting = false;
        self.delay.clear();
    }
    fn update(&mut self, p: &Params) {
        self.unit.set(settings(|i| p.get(i), p.get(LOOK)));
        self.unit.listens = p.get(LISTEN) as usize == 1;
        // The meters show the new settings after one more piece.
        self.resting = false;
    }
    fn settled(&self) -> bool {
        self.resting
    }
    fn measures_twice(&self, params: &Params) -> bool {
        params.get(FOLLOW) >= 0.5
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        // What the detector is given, and whether anything at all came in: the
        // bits of every number gathered up, the sign left out.
        let mut det = [[0.0f64; CHUNK]; 2];
        let mut heard = 0;
        let keyed = match io.key() {
            Some((l, r)) => {
                for (d, key) in det.iter_mut().zip([l, r]) {
                    for (d, &x) in d.iter_mut().zip(&key[..n]) {
                        *d = x as f64;
                        heard |= x.to_bits() << 1;
                    }
                }
                true
            }
            None => false,
        };
        for (c, side) in [&*io.left, &*io.right].into_iter().enumerate() {
            for (i, &x) in side[..n].iter().enumerate() {
                heard |= x.to_bits() << 1;
                if !keyed {
                    det[c][i] = x as f64;
                }
            }
        }
        let off_grid = self.gridded && io.frame.rem_euclid(CHUNK as i64) != 0;
        let shift = if !keyed && io.params.get(FOLLOW) >= 0.5 {
            let deep = io.auto.is_deep();
            follow_shift(if self.gridded { io.auto.grid_input_lufs(0) } else { io.auto.input_lufs(0, 0) }, deep)
        } else {
            0.0
        };
        let listen = io.params.get(LISTEN) as usize;
        self.silent = if heard == 0 { self.silent.saturating_add(n as u32) } else { 0 };
        // Nothing in, nothing left over: the output is the silent input.
        self.resting = self.silent as usize > self.reserve + CHUNK && self.unit.at_rest();
        if self.resting {
            self.unit.run(&[[0.0; CHUNK]; 2], n, shift, &mut [[0.0; CHUNK]; 2]);
            io.meters[0] = 0.0;
            io.meters[1] = (io.params.get(0) + shift) as f32;
            return;
        }
        self.unit.prepare(off_grid);
        let mut gr = [[0.0f64; CHUNK]; 2];
        self.unit.run(&det, n, shift, &mut gr);
        if listen == 1 {
            for (out, key) in [&mut *io.left, &mut *io.right].into_iter().zip(&self.unit.heard) {
                for (out, &x) in out[..n].iter_mut().zip(key) {
                    *out = x as f32;
                }
            }
        }
        self.delay.run(&mut io.left[..n], &mut io.right[..n], self.reserve);
        if listen != 1 {
            let (makeup, moves) = (io.params.was(MAKEUP) as f32, (io.params.get(MAKEUP) - io.params.was(MAKEUP)) as f32);
            // Sides that move together have one gain: compared as bits, all at
            // once, and worked out once.
            let same = gr[0].iter().zip(&gr[1]).fold(0, |m, (l, r)| m | (l.to_bits() ^ r.to_bits())) == 0;
            let mut gain = [0.0f32; CHUNK];
            for (c, out) in [&mut *io.left, &mut *io.right].into_iter().enumerate() {
                if c == 0 || !same {
                    if listen == 2 {
                        for i in 0..CHUNK {
                            gain[i] = 1.0 - gain32(-gr[c][i] as f32);
                        }
                    } else if moves == 0.0 {
                        for i in 0..CHUNK {
                            gain[i] = gain32(makeup - gr[c][i] as f32);
                        }
                    } else {
                        for i in 0..CHUNK {
                            gain[i] = gain32(makeup + moves * ((i + 1) as f32 / n as f32) - gr[c][i] as f32);
                        }
                    }
                }
                for (o, &g) in out[..n].iter_mut().zip(&gain) {
                    *o *= g;
                }
            }
        }
        io.meters[0] = gr[0][n - 1].max(gr[1][n - 1]) as f32;
        io.meters[1] = (io.params.get(0) + shift) as f32;
        let (attack, release) = self.unit.times_taken();
        io.meters[2] = attack as f32;
        io.meters[3] = release as f32;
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
    let mut t = Comp { unit: Unit::new(reserve), delay: Delay::new(reserve), reserve, silent: 0, resting: false, gridded };
    t.update(p);
    Box::new(t)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:comp",
    version: 1,
    label: "Compressor",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: &["reduction_db", "threshold_db", "attack_ms", "release_ms"],
    auto: Auto::LEVEL,
    make,
}, Def {
    kind: "paw:comp",
    version: 2,
    label: "Compressor",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: true,
    meters: &["reduction_db", "threshold_db", "attack_ms", "release_ms"],
    auto: Auto::LEVEL,
    make: make_gridded,
}];
