//! Linear phase for `paw:eq`: one long symmetric filter made from the analog
//! ideal of the whole curve (frequency sampling with a tapered window), run as a
//! uniformly partitioned overlap-save convolution (Stockham 1966). Stereo, mid,
//! side, left and right bands combine into a two by two matrix of filters, so
//! every band keeps its place without any phase shift. A changed curve is built
//! a small piece per 16 samples and then faded in, so a knob move never stalls
//! the audio thread.
//!
//! After a start or a jump the output of the first `delay` samples lies before
//! the place played from and is never heard. The filter is built a piece at a
//! time during that stretch, so pressing Play costs no more than playing.

use super::design::{ideal_power, sections, Analog, Band, SECTIONS};
use super::pair::Pair;
use crate::math::{cos, sin, PI};
use crate::tool::RATE;

/// The processor's own square root: exact by the IEEE rules, so every host gets
/// the same bits, and far cheaper than the library's in WebAssembly.
fn sqrt(x: f64) -> f64 {
    x.sqrt()
}

/// (filter length, partition) for each resolution. Delay is half the length
/// plus one partition.
pub const RESOLUTIONS: [(usize, usize); 3] = [(4096, 512), (16384, 512), (65536, 1024)];

/// A new filter comes in over this many samples.
const FADE: usize = 2048;

/// Butterflies of the design transform done in one piece of a build, so that
/// no piece is long.
const BUTTERFLIES: usize = 8192;

pub const fn delay_of(resolution: usize) -> usize {
    RESOLUTIONS[resolution].0 / 2 + RESOLUTIONS[resolution].1
}

/// A radix-2 transform with its factors prepared.
struct Fft {
    n: usize,
    turn: Vec<(f64, f64)>,
}

impl Fft {
    fn new(n: usize) -> Fft {
        let turn = (0..n / 2)
            .map(|i| {
                let a = -2.0 * PI * i as f64 / n as f64;
                (cos(a), sin(a))
            })
            .collect();
        Fft { n, turn }
    }
    fn stages(&self) -> usize {
        self.n.trailing_zeros() as usize
    }
    /// Where element `i` belongs before the first stage.
    #[inline]
    fn place(&self, i: usize) -> usize {
        i.reverse_bits() >> (usize::BITS - self.n.trailing_zeros())
    }
    fn reorder(&self, x: &mut [(f64, f64)]) {
        for i in 0..self.n {
            let j = self.place(i);
            if j > i {
                x.swap(i, j);
            }
        }
    }
    fn stage(&self, x: &mut [(f64, f64)], stage: usize, inverse: bool) {
        self.butterflies(x, stage, inverse, 0, self.n / 2);
    }
    /// Butterflies `from..to` of a stage.
    fn butterflies(&self, x: &mut [(f64, f64)], stage: usize, inverse: bool, from: usize, to: usize) {
        let half = 1 << stage;
        let stride = self.n / (2 * half);
        let mut at = from;
        while at < to {
            let (start, first) = ((at >> stage) * 2 * half, at & (half - 1));
            let last = half.min(first + (to - at));
            for k in first..last {
                let (wr, mut wi) = self.turn[k * stride];
                if inverse {
                    wi = -wi;
                }
                let (a, b) = (x[start + k], x[start + k + half]);
                let t = (b.0 * wr - b.1 * wi, b.0 * wi + b.1 * wr);
                x[start + k] = (a.0 + t.0, a.1 + t.1);
                x[start + k + half] = (a.0 - t.0, a.1 - t.1);
            }
            at += last - first;
        }
    }
    /// The whole transform; the inverse is not scaled.
    fn run(&self, x: &mut [(f64, f64)], inverse: bool) {
        self.reorder(x);
        for s in 0..self.stages() {
            self.stage(x, s, inverse);
        }
    }
}

/// Where a band works: stereo, mid, side, left, right.
fn matrix(channel: usize, h: f64) -> [f64; 4] {
    let d = (h - 1.0) * 0.5;
    match channel {
        1 => [1.0 + d, d, d, 1.0 + d],
        2 => [1.0 + d, -d, -d, 1.0 + d],
        3 => [h, 0.0, 0.0, 1.0],
        4 => [1.0, 0.0, 0.0, h],
        _ => [h, 0.0, 0.0, h],
    }
}

/// The zero-phase curve at `f` Hz as [left from left, left from right, right
/// from left, right from right], bands applied in order.
pub fn response(bands: &[(Band, usize)], f: f64) -> [f64; 4] {
    let mut m = [1.0, 0.0, 0.0, 1.0];
    let mut list = [Analog::default(); SECTIONS];
    for (band, channel) in bands {
        let n = sections(band, &mut list);
        m = after(&matrix(*channel, sqrt(ideal_power(&list[..n], f))), &m);
    }
    m
}

/// `m` with `b` after it.
fn after(b: &[f64; 4], m: &[f64; 4]) -> [f64; 4] {
    [b[0] * m[0] + b[1] * m[2], b[0] * m[1] + b[1] * m[3], b[2] * m[0] + b[3] * m[2], b[2] * m[1] + b[3] * m[3]]
}

/// One band's analog sections, worked out once per build.
#[derive(Clone, Copy, Default)]
struct Shaped {
    list: [Analog; SECTIONS],
    count: usize,
    channel: usize,
}

impl Shaped {
    /// Gain at `f` Hz.
    #[inline]
    fn gain(&self, f: f64) -> f64 {
        sqrt(ideal_power(&self.list[..self.count], f))
    }

    /// Numerator and denominator of the squared gain at two frequencies.
    #[inline]
    fn power(&self, f: Pair) -> (Pair, Pair) {
        let (mut top, mut bottom) = (Pair::splat(1.0), Pair::splat(1.0));
        for s in &self.list[..self.count] {
            let x = f * (1.0 / s.hz);
            let x2 = x * x;
            let n = Pair::splat(s.b[0]) - x2 * s.b[2];
            let d = Pair::splat(s.a[0]) - x2 * s.a[2];
            top = top * (n * n + x2 * (s.b[1] * s.b[1]));
            bottom = bottom * (d * d + x2 * (s.a[1] * s.a[1]));
        }
        (top, bottom)
    }
}

/// The partitions of the four filters, and whether only the diagonal matters.
struct Filter {
    parts: [Vec<(f64, f64)>; 4],
    plain: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Step {
    Idle,
    Bins(usize),
    /// Stage and butterfly of the design transform.
    Turn(usize, usize),
    Parts(usize),
    Ready,
}

pub struct Linear {
    length: usize,
    part: usize,
    fft: Fft,
    design: Fft,
    /// The bands to build, with their channel.
    pub wanted: Vec<(Band, usize)>,
    /// The same, ready to be evaluated.
    shaped: Vec<Shaped>,
    /// Samples until the output is heard, after a start or a jump.
    quiet: usize,
    /// Silent samples taken in since the last sound.
    still: usize,
    /// The filter for this start is still to be put in use.
    owed: bool,
    spectrum: [Vec<(f64, f64)>; 2],
    window: Vec<f64>,
    step: Step,
    /// The filter in use and the one being built.
    filters: [Filter; 2],
    now: usize,
    /// Input spectra, newest at `head`.
    history: Vec<(f64, f64)>,
    head: usize,
    input: Vec<(f64, f64)>,
    output: Vec<(f64, f64)>,
    scratch: [Vec<(f64, f64)>; 2],
    count: usize,
    faded: usize,
}

impl Linear {
    pub fn new(resolution: usize, bands: usize) -> Linear {
        let (length, part) = RESOLUTIONS[resolution];
        let size = 2 * part;
        let parts = length / part + 1;
        let big = 2 * length.next_power_of_two();
        let taper = length / 8;
        let window = (0..=length)
            .map(|i| {
                let edge = i.min(length - i);
                if edge >= taper { 1.0 } else { 0.5 - 0.5 * cos(PI * (edge as f64 + 0.5) / (taper as f64 + 0.5)) }
            })
            .collect();
        let zero = |n: usize| vec![(0.0, 0.0); n];
        let filter = || Filter { parts: [zero(parts * size), zero(parts * size), zero(parts * size), zero(parts * size)], plain: true };
        Linear {
            length,
            part,
            fft: Fft::new(size),
            design: Fft::new(big),
            wanted: Vec::with_capacity(bands),
            shaped: Vec::with_capacity(bands),
            quiet: length / 2 + part,
            still: 0,
            owed: false,
            spectrum: [zero(big), zero(big)],
            window,
            step: Step::Idle,
            filters: [filter(), filter()],
            now: 0,
            history: zero(parts * size),
            head: 0,
            input: zero(size),
            output: zero(part),
            scratch: [zero(size), zero(size)],
            count: 0,
            faded: 0,
        }
    }

    pub fn delay(&self) -> usize {
        self.length / 2 + self.part
    }

    /// Forget the sound and line the blocks up with the song position.
    pub fn reset(&mut self) {
        self.history.fill((0.0, 0.0));
        self.input.fill((0.0, 0.0));
        self.output.fill((0.0, 0.0));
        self.head = 0;
        self.count = 0;
        self.faded = 0;
        self.step = Step::Idle;
        self.quiet = self.delay();
        self.still = 0;
        self.owed = false;
    }

    pub fn align(&mut self, frame: i64) {
        self.count = frame.rem_euclid(self.part as i64) as usize;
    }

    pub fn idle(&self) -> bool {
        self.step == Step::Idle
    }

    /// Whether silence in gives silence out from here on: every block held is
    /// silent and no filter is on the way.
    pub fn settled(&self) -> bool {
        self.quiet == 0 && self.step == Step::Idle && !self.owed && self.still >= self.length + 4 * self.part
    }

    /// Puts the filter being built in use.
    fn swap(&mut self) {
        self.now = 1 - self.now;
        self.step = Step::Idle;
        self.faded = 0;
        self.owed = false;
    }

    fn finish(&mut self) {
        while self.step != Step::Ready {
            self.work();
        }
        self.swap();
    }

    /// Builds the filter for `wanted` for a start or a jump: in pieces, to be
    /// in use before anything is heard.
    pub fn start(&mut self) {
        self.begin();
        self.owed = true;
    }

    /// One piece of the build while playing. A filter nobody has heard the
    /// output of yet changes over without a fade.
    pub fn advance(&mut self) {
        self.work();
        if self.step == Step::Ready && self.quiet >= self.part {
            self.swap();
        }
    }

    /// Starts building the filter for `wanted`.
    pub fn begin(&mut self) {
        self.filters[1 - self.now].plain = self.wanted.iter().all(|w| w.1 == 0);
        self.shaped.clear();
        for (band, channel) in &self.wanted {
            let mut shaped = Shaped { channel: *channel, ..Shaped::default() };
            shaped.count = sections(band, &mut shaped.list);
            self.shaped.push(shaped);
        }
        self.step = Step::Bins(0);
    }

    /// The curve at bins `from..to` of the design grid.
    fn bins(&mut self, from: usize, to: usize) {
        let big = self.design.n;
        let step = RATE / big as f64;
        if self.filters[1 - self.now].plain {
            let mut k = from;
            while k < to {
                let f = Pair::new(k as f64 * step, (k + 1) as f64 * step);
                let mut power = Pair::splat(1.0);
                for band in &self.shaped {
                    let (top, bottom) = band.power(f);
                    power = power * (top / bottom);
                }
                let gain = power.sqrt().get();
                for (i, &h) in gain.iter().enumerate().take(to - k) {
                    let (up, down) = (self.design.place(k + i), self.design.place((big - k - i) % big));
                    self.spectrum[0][up] = (h, 0.0);
                    self.spectrum[0][down] = (h, 0.0);
                }
                k += 2;
            }
            return;
        }
        for k in from..to {
            let f = k as f64 * step;
            let mut m = [1.0, 0.0, 0.0, 1.0];
            for band in &self.shaped {
                let b = matrix(band.channel, band.gain(f));
                m = after(&b, &m);
            }
            for (pair, spectrum) in self.spectrum.iter_mut().enumerate() {
                // Two real, even responses share one transform.
                let v = (m[2 * pair], m[2 * pair + 1]);
                spectrum[self.design.place(k)] = v;
                spectrum[self.design.place((big - k) % big)] = v;
            }
        }
    }

    /// One piece of the build.
    fn work(&mut self) {
        let big = self.design.n;
        match self.step {
            Step::Idle | Step::Ready => {}
            Step::Bins(from) => {
                let to = (from + 256).min(big / 2 + 1);
                self.bins(from, to);
                self.step = if to == big / 2 + 1 { Step::Turn(0, 0) } else { Step::Bins(to) };
            }
            Step::Turn(stage, from) => {
                // A plain filter needs only the first element.
                let count = if self.filters[1 - self.now].plain { 1 } else { 2 };
                let to = (from + BUTTERFLIES / count).min(big / 2);
                for spectrum in self.spectrum.iter_mut().take(count) {
                    self.design.butterflies(spectrum, stage, true, from, to);
                }
                self.step = if to < big / 2 {
                    Step::Turn(stage, to)
                } else if stage + 1 == self.design.stages() {
                    Step::Parts(0)
                } else {
                    Step::Turn(stage + 1, 0)
                };
            }
            Step::Parts(p) => {
                let size = self.fft.n;
                let half = self.length / 2;
                let next = &mut self.filters[1 - self.now];
                for element in 0..if next.plain { 1 } else { 4 } {
                    let target = &mut next.parts[element][p * size..(p + 1) * size];
                    target.fill((0.0, 0.0));
                    for (i, slot) in target.iter_mut().enumerate().take(self.part) {
                        let n = p * self.part + i;
                        if n > self.length {
                            break;
                        }
                        let at = (n + big - half) % big;
                        let v = self.spectrum[element / 2][at];
                        let h = if element % 2 == 0 { v.0 } else { v.1 };
                        slot.0 = h * self.window[n] / big as f64;
                    }
                    self.fft.run(target, false);
                }
                let parts = self.length / self.part + 1;
                self.step = if p + 1 == parts { Step::Ready } else { Step::Parts(p + 1) };
            }
        }
    }

    /// One block of output through `filter`, into `scratch[0]`.
    fn convolve(&mut self, which: usize) {
        let size = self.fft.n;
        let parts = self.length / self.part + 1;
        let filter = &self.filters[which];
        let out = &mut self.scratch[0];
        out.fill((0.0, 0.0));
        for p in 0..parts {
            let x = &self.history[((self.head + parts - p) % parts) * size..][..size];
            let at = p * size;
            if filter.plain {
                // Left and right share the real filter, so the pair goes through as one.
                for (i, o) in out.iter_mut().enumerate() {
                    let h = filter.parts[0][at + i];
                    o.0 += h.0 * x[i].0 - h.1 * x[i].1;
                    o.1 += h.0 * x[i].1 + h.1 * x[i].0;
                }
            } else {
                for (i, o) in out.iter_mut().enumerate() {
                    let (a, b) = (x[i], x[(size - i) % size]);
                    let left = ((a.0 + b.0) * 0.5, (a.1 - b.1) * 0.5);
                    let right = ((a.1 + b.1) * 0.5, (b.0 - a.0) * 0.5);
                    let mul = |h: (f64, f64), v: (f64, f64)| (h.0 * v.0 - h.1 * v.1, h.0 * v.1 + h.1 * v.0);
                    let (ll, lr) = (mul(filter.parts[0][at + i], left), mul(filter.parts[1][at + i], right));
                    let (rl, rr) = (mul(filter.parts[2][at + i], left), mul(filter.parts[3][at + i], right));
                    let (yl, yr) = ((ll.0 + lr.0, ll.1 + lr.1), (rl.0 + rr.0, rl.1 + rr.1));
                    o.0 += yl.0 - yr.1;
                    o.1 += yl.1 + yr.0;
                }
            }
        }
        self.fft.run(out, true);
    }

    fn block(&mut self) {
        let size = self.fft.n;
        let parts = self.length / self.part + 1;
        self.head = (self.head + 1) % parts;
        let slot = &mut self.history[self.head * size..][..size];
        slot.copy_from_slice(&self.input);
        self.fft.run(slot, false);
        self.input.copy_within(self.part.., 0);
        if self.quiet >= self.part {
            self.output.fill((0.0, 0.0));
            return;
        }
        if self.owed {
            self.finish();
        }
        self.convolve(self.now);
        let scale = 1.0 / size as f64;
        for i in 0..self.part {
            let v = self.scratch[0][self.part + i];
            self.output[i] = (v.0 * scale, v.1 * scale);
        }
        if self.step == Step::Ready {
            // Both filters run while the new one comes in.
            self.convolve(1 - self.now);
            for i in 0..self.part {
                let t = (self.faded + i + 1) as f64 / FADE as f64;
                let v = self.scratch[0][self.part + i];
                let o = &mut self.output[i];
                o.0 += (v.0 * scale - o.0) * t.min(1.0);
                o.1 += (v.1 * scale - o.1) * t.min(1.0);
            }
            self.faded += self.part;
            if self.faded >= FADE {
                self.swap();
            }
        }
    }

    /// One sample in, the sample `delay()` samples ago filtered out.
    #[inline]
    pub fn tick(&mut self, left: f64, right: f64) -> (f64, f64) {
        let out = self.output[self.count];
        self.quiet = self.quiet.saturating_sub(1);
        self.still = if left == 0.0 && right == 0.0 { self.still.saturating_add(1) } else { 0 };
        self.input[self.part + self.count] = (left, right);
        self.count += 1;
        if self.count == self.part {
            self.block();
            self.count = 0;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::eq::design::Shape;

    #[test]
    fn a_start_is_built_before_anything_is_heard() {
        let band = |hz: f64, db: f64| Band { shape: Shape::Bell, hz, db, q: 2.0, order: 2, cut_db: 0.0 };
        for resolution in 0..RESOLUTIONS.len() {
            // Stereo alone needs one design; mid and side bands need two.
            for channel in [0, 2] {
                let make = || {
                    let mut f = Linear::new(resolution, 2);
                    f.wanted.extend([(band(200.0, 6.0), 0), (band(3000.0, -9.0), channel)]);
                    f.align(RESOLUTIONS[resolution].1 as i64 - 1);
                    f.start();
                    f
                };
                let (mut pieces, mut at_once) = (make(), make());
                at_once.finish();
                let mut seed = 7u32;
                let mut noise = || {
                    seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    (seed >> 8) as f64 / (1u32 << 24) as f64 - 0.5
                };
                let delay = pieces.delay();
                let mut heard = 0.0f64;
                for t in 0..delay + 4 * RESOLUTIONS[resolution].1 {
                    if t % 32 == 0 {
                        pieces.advance();
                    }
                    if pieces.count + 1 == pieces.part && pieces.quiet <= pieces.part {
                        assert!(!pieces.owed, "resolution {resolution}, channel {channel}: still building when first heard");
                    }
                    let (l, r) = (noise(), noise());
                    let (a, b) = (pieces.tick(l, r), at_once.tick(l, r));
                    if t >= delay {
                        assert_eq!(a, b, "resolution {resolution}, channel {channel}, sample {t}");
                        heard = heard.max(a.0.abs());
                    }
                }
                assert!(heard > 0.1);
            }
        }
    }
}
