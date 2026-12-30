//! Stereo convolution without delay: the first 128 taps directly, the rest in
//! partitions of growing size. The work of a longer partition (its transforms,
//! one stage at a time, and its products) is spread evenly over the blocks up to
//! where it is needed, so a long response, or several at once, costs about the
//! same in every block.
//!
//! W. G. Gardner, "Efficient convolution without input-output delay" (JAES 43,
//! 1995); E. Battenberg and R. Avižienis, "Implementing real-time partitioned
//! convolution algorithms on conventional operating systems" (DAFx 2011). Both
//! sides go through one complex transform. Blocks are cut on the song position,
//! so the same sound at the same place gives the same bits.
//!
//! A response can be replaced while it plays: the new one is prepared a
//! partition per block, run beside the old one until it is full, and faded in.

use crate::tools::multiband::crossover::fft::Fft;

/// Taps computed directly.
const HEAD: usize = 128;
/// Partition size and first tap of each level. A level computes its output one
/// block ahead (the first) or two (the others), which spreads its work.
const LEVELS: [(usize, usize); 3] = [(128, 128), (512, 1024), (4096, 8192)];
const BASE: usize = 128;

/// The partitions a level holds for a response of `len` taps: up to where the
/// next level starts.
fn partitions(level: usize, len: usize) -> usize {
    let (p, start) = LEVELS[level];
    let end = LEVELS.get(level + 1).map_or(len, |next| next.1.min(len));
    end.saturating_sub(start).div_ceil(p)
}
/// The first and last block step of each longer level's work.
const WHEN: [i64; 3] = [0, 0, 1];
const DONE: [i64; 3] = [0, 3, 30];
/// What a piece of a transform, one partition's products and the joining of the
/// sums cost, against each other.
const STAGE: usize = 2;
const PRODUCTS: usize = 3;
const JOIN: usize = 2;
/// Samples a new response runs unheard, and the fade to it.
const PRIME: u32 = 3 * 4096;
const FADE: u32 = 4096;

/// The taps of a response: a stretch of a recording, faded at its end and
/// scaled.
#[derive(Clone, Copy)]
pub struct Taps<'a> {
    pub source: &'a [Vec<f32>; 2],
    pub start: usize,
    pub len: usize,
    pub gain: f32,
}

impl Taps<'_> {
    #[inline]
    fn at(&self, i: usize) -> [f32; 2] {
        if i >= self.len {
            return [0.0; 2];
        }
        // A fade over the last tenth, at least 5 ms, only when the end is cut.
        let whole = self.start + self.len >= self.source[0].len();
        let fade = (self.len / 10).max(240).min(self.len);
        let w = if whole || i < self.len - fade { 1.0 } else { (self.len - i) as f32 / (fade + 1) as f32 };
        let n = self.start + i;
        let read = |c: usize| self.source[c].get(n).copied().unwrap_or(0.0) * self.gain * w;
        [read(0), read(1)]
    }
}

#[inline(always)]
fn bins(p: usize) -> usize {
    (p + 4) & !3
}

struct Kernel {
    /// Newest tap first.
    head: [[f32; HEAD]; 2],
    /// Per level and partition: left real and imaginary, right real and
    /// imaginary spectra.
    spectra: [Vec<f32>; 3],
    parts: [usize; 3],
}

struct Level {
    p: usize,
    start: usize,
    fft: Fft,
    /// The last block and the one filling, per side.
    input: [Vec<f32>; 2],
    re: Vec<f32>,
    im: Vec<f32>,
    /// Spectra of the input blocks, newest at `at`.
    ring: Vec<f32>,
    slots: usize,
    at: usize,
    sum: [Vec<f32>; 2],
    /// Per response and side: the output of this block and of the next.
    out: [[Vec<f32>; 2]; 2],
    next: [[Vec<f32>; 2]; 2],
    pending: bool,
    /// The work under way: the responses it is for, their partitions, the next
    /// piece and the cost of those done.
    on: [bool; 2],
    parts: [usize; 2],
    piece: usize,
    spent: usize,
    /// Holds sound: the level has worked since it was last left out.
    used: bool,
}

/// Separates the spectra of the two sides from a transform of left + i right.
fn split(re: &[f32], im: &[f32], into: &mut [f32], b: usize) {
    let n = re.len();
    let (l, r) = into.split_at_mut(2 * b);
    let (lr, li) = l.split_at_mut(b);
    let (rr, ri) = r.split_at_mut(b);
    for k in 0..b {
        if k > n / 2 {
            (lr[k], li[k], rr[k], ri[k]) = (0.0, 0.0, 0.0, 0.0);
            continue;
        }
        let m = (n - k) % n;
        lr[k] = 0.5 * (re[k] + re[m]);
        li[k] = 0.5 * (im[k] - im[m]);
        rr[k] = 0.5 * (im[k] + im[m]);
        ri[k] = 0.5 * (re[m] - re[k]);
    }
}

/// Adds the product of an input spectrum and a partition to `sum`.
#[inline]
fn multiply(sum: &mut [f32], x: &[f32], h: &[f32], b: usize) {
    for side in 0..2 {
        let from = 2 * side * b;
        let (yr, yi) = sum[from..from + 2 * b].split_at_mut(b);
        let (xr, xi) = x[from..from + 2 * b].split_at(b);
        let (hr, hi) = h[from..from + 2 * b].split_at(b);
        for (((((yr, yi), xr), xi), hr), hi) in yr.chunks_exact_mut(4).zip(yi.chunks_exact_mut(4)).zip(xr.chunks_exact(4)).zip(xi.chunks_exact(4)).zip(hr.chunks_exact(4)).zip(hi.chunks_exact(4)) {
            for k in 0..4 {
                yr[k] += xr[k] * hr[k] - xi[k] * hi[k];
                yi[k] += xr[k] * hi[k] + xi[k] * hr[k];
            }
        }
    }
}

impl Level {
    fn new(level: usize, longest: usize) -> Level {
        let (p, start) = LEVELS[level];
        let slots = partitions(level, longest).max(1);
        let b = bins(p);
        let pair = || [vec![0.0; p], vec![0.0; p]];
        Level {
            p,
            start,
            fft: Fft::new(2 * p),
            input: [vec![0.0; 2 * p], vec![0.0; 2 * p]],
            re: vec![0.0; 2 * p],
            im: vec![0.0; 2 * p],
            ring: vec![0.0; slots * 4 * b],
            slots,
            at: 0,
            sum: [vec![0.0; 4 * b], vec![0.0; 4 * b]],
            out: [pair(), pair()],
            next: [pair(), pair()],
            pending: false,
            on: [false; 2],
            parts: [0; 2],
            piece: 0,
            spent: 0,
            used: false,
        }
    }

    fn reset(&mut self) {
        self.input.iter_mut().for_each(|v| v.fill(0.0));
        self.ring.fill(0.0);
        self.at = 0;
        self.sum.iter_mut().for_each(|v| v.fill(0.0));
        self.out.iter_mut().chain(self.next.iter_mut()).flatten().for_each(|v| v.fill(0.0));
        self.pending = false;
        self.used = false;
    }

    /// Passes a finished block by: no response in use reaches this level. The
    /// input is kept and everything worked out from it forgotten.
    fn pass(&mut self) {
        let p = self.p;
        for side in &mut self.input {
            side.copy_within(p.., 0);
        }
        if self.used {
            self.ring.fill(0.0);
            self.out.iter_mut().chain(self.next.iter_mut()).flatten().for_each(|v| v.fill(0.0));
            self.pending = false;
            self.used = false;
        }
    }

    /// Takes the finished block into the transform buffers.
    fn take(&mut self) {
        let p = self.p;
        self.re.copy_from_slice(&self.input[0]);
        self.im.copy_from_slice(&self.input[1]);
        for side in &mut self.input {
            side.copy_within(p.., 0);
        }
        for s in &mut self.sum {
            s.fill(0.0);
        }
    }

    /// One stage of the input's transform; the last one files the spectra.
    fn transform(&mut self, stage: usize) {
        self.fft.step(&mut self.re, &mut self.im, stage);
        if stage + 1 == self.fft.steps() {
            let b = bins(self.p);
            self.at = (self.at + 1) % self.slots;
            let at = self.at * 4 * b;
            split(&self.re, &self.im, &mut self.ring[at..at + 4 * b], b);
        }
    }

    /// Adds partition `j` of a response.
    fn gather(&mut self, k: usize, kernel: &Kernel, level: usize, j: usize) {
        let b = bins(self.p);
        let slot = (self.at + self.slots - j) % self.slots;
        multiply(&mut self.sum[k], &self.ring[slot * 4 * b..][..4 * b], &kernel.spectra[level][j * 4 * b..][..4 * b], b);
    }

    /// Turns the sums into the block that follows, `k`'s own: piece 0 joins the
    /// two sides, each later one is a stage of the transform back.
    fn finish(&mut self, k: usize, piece: usize, direct: bool) {
        let (p, b) = (self.p, bins(self.p));
        let n = 2 * p;
        if piece == 0 {
            let (l, r) = self.sum[k].split_at(2 * b);
            let (lr, li) = l.split_at(b);
            let (rr, ri) = r.split_at(b);
            for i in 0..=p {
                self.re[i] = lr[i] - ri[i];
                self.im[i] = li[i] + rr[i];
            }
            for i in 1..p {
                self.re[n - i] = lr[i] + ri[i];
                self.im[n - i] = rr[i] - li[i];
            }
            return;
        }
        // Back is forward with the two parts swapped, then divided by the length.
        self.fft.step(&mut self.im, &mut self.re, piece - 1);
        if piece == self.fft.steps() {
            let scale = 1.0 / n as f32;
            let into = if direct { &mut self.out[k] } else { &mut self.next[k] };
            for (into, from) in into.iter_mut().zip([&self.re, &self.im]) {
                for (o, v) in into.iter_mut().zip(&from[p..]) {
                    *o = v * scale;
                }
            }
        }
    }

    /// Does the next piece of the work under way and returns its cost, or
    /// nothing when all is done. The order is always: transform, the products of
    /// each response, each response's way back.
    fn next_piece(&mut self, kernels: &[Kernel; 2], level: usize) -> Option<usize> {
        let stages = self.fft.steps();
        let mut piece = self.piece;
        self.piece += 1;
        if piece < stages {
            self.transform(piece);
            return Some(STAGE);
        }
        piece -= stages;
        for k in 0..2 {
            if piece < self.parts[k] {
                self.gather(k, &kernels[k], level, piece);
                return Some(PRODUCTS);
            }
            piece -= self.parts[k];
        }
        for k in (0..2).filter(|&k| self.on[k]) {
            if piece <= stages {
                self.finish(k, piece, false);
                return Some(if piece == 0 { JOIN } else { STAGE });
            }
            piece -= stages + 1;
        }
        None
    }

    fn cost(&self) -> usize {
        let stages = self.fft.steps();
        let back = self.on.iter().filter(|&&on| on).count() * (JOIN + stages * STAGE);
        stages * STAGE + (self.parts[0] + self.parts[1]) * PRODUCTS + back
    }
}

pub struct Convolver {
    kernels: [Kernel; 2],
    levels: [Level; 3],
    /// Past input, written twice so a read never wraps, newest first.
    past: [Vec<f32>; 2],
    at: usize,
    live: usize,
    /// How far the other response is prepared: (level, partition).
    building: Option<(usize, usize)>,
    /// Samples since both responses run.
    both: Option<u32>,
    longest: usize,
    len: [usize; 2],
    /// Input samples of silence in a row.
    quiet: usize,
    /// Transform buffers for preparing a response.
    build: [Vec<f32>; 2],
}

impl Convolver {
    /// Room for responses up to `longest` taps.
    pub fn new(longest: usize) -> Convolver {
        let longest = longest.max(HEAD);
        let levels = [0, 1, 2].map(|i| Level::new(i, longest));
        let kernel = || {
            let spectra = [0, 1, 2].map(|i| vec![0.0; levels[i].slots * 4 * bins(levels[i].p)]);
            Kernel { head: [[0.0; HEAD]; 2], spectra, parts: [0; 3] }
        };
        Convolver {
            kernels: [kernel(), kernel()],
            levels,
            past: [vec![0.0; 2 * HEAD], vec![0.0; 2 * HEAD]],
            at: 0,
            live: 0,
            building: None,
            both: None,
            longest,
            len: [0; 2],
            quiet: 0,
            build: [vec![0.0; 2 * LEVELS[2].0], vec![0.0; 2 * LEVELS[2].0]],
        }
    }

    /// Forgets all sound. A response already running beside the old one takes
    /// its place; returns true when one was still being prepared and is dropped.
    pub fn reset(&mut self) -> bool {
        self.levels.iter_mut().for_each(Level::reset);
        self.past.iter_mut().for_each(|v| v.fill(0.0));
        self.at = 0;
        self.quiet = 0;
        if self.both.take().is_some() {
            self.live = 1 - self.live;
        }
        self.building.take().is_some()
    }

    /// True when every response has rung out into exact silence.
    pub fn silent(&self) -> bool {
        self.building.is_none() && self.both.is_none() && self.quiet > self.tail()
    }

    /// Samples the response in use rings for, with the longest level's delay.
    pub fn tail(&self) -> usize {
        self.len[self.live] + 3 * LEVELS[2].0
    }

    /// Writes partition `part` of `level` of response `k`; level 0 part 0 also
    /// sets the direct taps.
    fn prepare(&mut self, k: usize, level: usize, part: usize, taps: &Taps) {
        let (p, start) = LEVELS[level];
        let b = bins(p);
        if level == 0 && part == 0 {
            for i in 0..HEAD {
                let v = taps.at(i);
                self.kernels[k].head[0][i] = v[0];
                self.kernels[k].head[1][i] = v[1];
            }
        }
        let from = start + part * p;
        if part >= self.kernels[k].parts[level] {
            return;
        }
        let [re, im] = &mut self.build;
        let (re, im) = (&mut re[..2 * p], &mut im[..2 * p]);
        for i in 0..p {
            [re[i], im[i]] = taps.at(from + i);
        }
        re[p..].fill(0.0);
        im[p..].fill(0.0);
        self.levels[level].fft.run(re, im);
        split(re, im, &mut self.kernels[k].spectra[level][part * 4 * b..][..4 * b], b);
    }

    fn count(&mut self, k: usize, len: usize) {
        let len = len.min(self.longest);
        self.len[k] = len;
        self.kernels[k].parts = [0, 1, 2].map(|i| partitions(i, len).min(self.levels[i].slots));
    }

    /// Takes a response at once, as when the tool is built.
    pub fn set(&mut self, taps: &Taps) {
        let k = self.live;
        self.count(k, taps.len);
        for level in 0..3 {
            for part in 0..self.kernels[k].parts[level].max(usize::from(level == 0)) {
                self.prepare(k, level, part, taps);
            }
        }
    }

    /// Starts a change to another response. Returns false while one is running,
    /// so the caller asks again later.
    pub fn change(&mut self, len: usize) -> bool {
        if self.building.is_some() || self.both.is_some() {
            return false;
        }
        self.count(1 - self.live, len);
        self.building = Some((0, 0));
        true
    }

    /// Prepares the next partition of the change under way; call at each block
    /// start with the taps given to `change`.
    pub fn work(&mut self, taps: &Taps) {
        let Some((level, part)) = self.building else { return };
        let k = 1 - self.live;
        self.prepare(k, level, part, taps);
        let mut next = (level, part + 1);
        while next.0 < 3 && next.1 >= self.kernels[k].parts[next.0] {
            next = (next.0 + 1, 0);
        }
        if next.0 < 3 {
            self.building = Some(next);
        } else {
            self.building = None;
            self.both = Some(0);
        }
    }

    pub fn changing(&self) -> bool {
        self.building.is_some()
    }

    /// One sample at song position `pos`.
    #[inline]
    pub fn tick(&mut self, pos: i64, x: [f32; 2]) -> [f32; 2] {
        self.quiet = if x == [0.0; 2] { self.quiet.saturating_add(1) } else { 0 };
        self.at = if self.at == 0 { HEAD - 1 } else { self.at - 1 };
        for c in 0..2 {
            self.past[c][self.at] = x[c];
            self.past[c][self.at + HEAD] = x[c];
        }
        if pos as usize & (BASE - 1) == 0 {
            self.spread(pos);
        }
        let mut out = self.output(self.live, pos);
        if let Some(n) = self.both {
            let new = self.output(1 - self.live, pos);
            let w = (n.saturating_sub(PRIME)) as f32 / FADE as f32;
            for c in 0..2 {
                out[c] += w * (new[c] - out[c]);
            }
            self.both = Some(n + 1);
            if n + 1 >= PRIME + FADE {
                self.live = 1 - self.live;
                self.both = None;
            }
        }
        // Each level keeps the input until its block is whole.
        for i in 0..3 {
            let p = self.levels[i].p;
            let at = pos as usize & (p - 1);
            for c in 0..2 {
                self.levels[i].input[c][p + at] = x[c];
            }
            if at == p - 1 {
                self.end_of_block(i);
            }
        }
        out
    }

    #[inline]
    fn output(&self, k: usize, pos: i64) -> [f32; 2] {
        let mut out = [0.0f32; 2];
        for (c, out) in out.iter_mut().enumerate() {
            let head = &self.kernels[k].head[c];
            let past = &self.past[c][self.at..self.at + HEAD];
            let mut sums = [0.0f32; 8];
            for (h, x) in head.chunks_exact(8).zip(past.chunks_exact(8)) {
                for j in 0..8 {
                    sums[j] += h[j] * x[j];
                }
            }
            *out = ((sums[0] + sums[4]) + (sums[1] + sums[5])) + ((sums[2] + sums[6]) + (sums[3] + sums[7]));
            for level in &self.levels {
                *out += level.out[k][c][pos as usize & (level.p - 1)];
            }
        }
        out
    }

    fn active(&self) -> [bool; 2] {
        let mut on = [false; 2];
        on[self.live] = true;
        if self.both.is_some() {
            on[1 - self.live] = true;
        }
        on
    }

    fn end_of_block(&mut self, i: usize) {
        let on = self.active();
        let level = &mut self.levels[i];
        if i == 0 {
            level.take();
            for stage in 0..level.fft.steps() {
                level.transform(stage);
            }
            for k in 0..2 {
                if on[k] {
                    for j in 0..self.kernels[k].parts[0].min(level.slots) {
                        level.gather(k, &self.kernels[k], 0, j);
                    }
                    for piece in 0..=level.fft.steps() {
                        level.finish(k, piece, true);
                    }
                }
            }
        } else if self.longest > level.start {
            // A response being prepared has its partitions counted already.
            let changing = self.building.is_some() || self.both.is_some();
            if self.kernels[self.live].parts[i] > 0 || (changing && self.kernels[1 - self.live].parts[i] > 0) {
                core::mem::swap(&mut level.out, &mut level.next);
                level.take();
                level.on = on;
                level.parts = [0, 1].map(|k| if on[k] { self.kernels[k].parts[i].min(level.slots) } else { 0 });
                (level.piece, level.spent) = (0, 0);
                level.pending = true;
                level.used = true;
            } else {
                level.pass();
            }
        }
    }

    /// The share of the longer levels' work that falls in this block.
    fn spread(&mut self, pos: i64) {
        for i in 1..3 {
            let level = &mut self.levels[i];
            if !level.pending {
                continue;
            }
            let steps = (level.p / BASE) as i64;
            let step = pos.rem_euclid(level.p as i64) / BASE as i64;
            let (first, last) = (WHEN[i], DONE[i].min(steps - 1));
            if step < first {
                continue;
            }
            // By the end of this block this much of the whole cost is done.
            let due = if step >= last { usize::MAX } else { level.cost() * (step - first + 1) as usize / (last - first + 1) as usize };
            while level.spent < due {
                match level.next_piece(&self.kernels, i) {
                    Some(cost) => level.spent += cost,
                    None => {
                        level.pending = false;
                        break;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::{noise, Stereo};

    fn response(len: usize, seed: u32) -> [Vec<f32>; 2] {
        let x = noise(len, seed, -30.0);
        x.map(|c| c.iter().enumerate().map(|(i, v)| v * (-3.0 * i as f32 / len as f32).exp()).collect())
    }

    fn taps(r: &[Vec<f32>; 2]) -> Taps<'_> {
        Taps { source: r, start: 0, len: r[0].len(), gain: 1.0 }
    }

    /// Plays `x` from `at` for `n` samples, preparing a change as a tool does.
    fn run(conv: &mut Convolver, x: &Stereo, at: &mut usize, n: usize, h: &[Vec<f32>; 2]) -> Vec<f32> {
        (0..n)
            .map(|_| {
                if conv.changing() && *at % BASE == 0 {
                    conv.work(&taps(h));
                }
                let y = conv.tick(*at as i64, [x[0][*at], x[1][*at]]);
                *at += 1;
                y[0]
            })
            .collect()
    }

    /// The largest difference from convolving directly, over the samples up to `at`.
    fn off(y: &[f32], x: &Stereo, at: usize, h: &[Vec<f32>; 2]) -> f64 {
        (0..y.len())
            .step_by(97)
            .map(|k| {
                let n = at - y.len() + k;
                let want: f64 = h[0].iter().take(n + 1).enumerate().map(|(i, v)| *v as f64 * x[0][n - i] as f64).sum();
                (want - y[k] as f64).abs()
            })
            .fold(0.0, f64::max)
    }

    /// No block does much more than its share of a longer level's work, and all
    /// of it is done in time.
    #[test]
    fn the_work_of_the_longer_partitions_is_spread_evenly() {
        let h = response(96_000, 5);
        let x = noise(40_960, 7, -12.0);
        let mut conv = Convolver::new(96_000);
        conv.set(&taps(&h));
        let mut periods = [0; 3];
        for n in 0..x[0].len() {
            let before = [1, 2].map(|i| (conv.levels[i].spent, conv.levels[i].pending));
            conv.tick(n as i64, [x[0][n], x[1][n]]);
            if n % BASE != 0 {
                continue;
            }
            for (i, (spent, pending)) in [1, 2].into_iter().zip(before) {
                let level = &conv.levels[i];
                if !pending {
                    continue;
                }
                let blocks = (DONE[i].min((level.p / BASE) as i64 - 1) - WHEN[i] + 1) as usize;
                let done = level.spent - spent;
                assert!(done <= level.cost() / blocks + STAGE.max(PRODUCTS), "level {i} at {n}: {done} of {}", level.cost());
                if !level.pending {
                    assert_eq!(level.spent, level.cost(), "level {i} at {n}");
                    periods[i] += 1;
                }
            }
        }
        assert!(periods[1] > 50 && periods[2] > 5, "{periods:?}");
    }

    /// A level no response reaches is left out; a longer response brought in
    /// later still comes out exact.
    #[test]
    fn levels_left_out_come_back_exact() {
        let (short, long) = (response(1440, 5), response(30_000, 6));
        let x = noise(400_000, 7, -12.0);
        let mut conv = Convolver::new(70_000);
        conv.set(&taps(&short));
        let mut at = 0;
        let y = run(&mut conv, &x, &mut at, 40_000, &short);
        assert!(off(&y[35_000..], &x, at, &short) < 1e-5);
        for h in [&long, &short, &long] {
            assert!(conv.change(h[0].len()));
            run(&mut conv, &x, &mut at, 60_000, h);
            let y = run(&mut conv, &x, &mut at, 5_000, h);
            assert!(off(&y, &x, at, h) < 1e-5, "{}: {}", h[0].len(), off(&y, &x, at, h));
        }
        // The measure tells one response from another.
        let y = run(&mut conv, &x, &mut at, 5_000, &long);
        assert!(off(&y, &x, at, &short) > 0.01);
    }
}
