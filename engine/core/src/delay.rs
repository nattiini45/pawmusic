//! A stereo delay line between two nodes. A build that replaces a running one
//! takes over its buffers, so history is handed over, not copied. A delay that
//! changes during play moves once the line holds enough, and the old and new
//! read points cross over in 10 ms, so matching delays never gaps or clicks.

use crate::graph::BLOCK;

pub const FADE: usize = 480;

#[derive(Clone, Default)]
pub struct DelayLine {
    buf: [Vec<f32>; 2],
    at: usize,
    delay: usize,
    from: usize,
    fade: usize,
    /// Samples of history in the buffers.
    held: usize,
    /// A delay to move to, and in how many samples.
    next: Option<(usize, usize)>,
}

fn size(delay: usize) -> usize {
    (delay + BLOCK + 1).next_power_of_two()
}

impl DelayLine {
    pub fn new(delay: usize) -> DelayLine {
        let n = size(delay);
        DelayLine { buf: [vec![0.0; n], vec![0.0; n]], delay, from: delay, ..DelayLine::default() }
    }
    /// The delay it is at, or is on its way to.
    pub fn delay(&self) -> usize {
        self.next.map_or(self.delay, |n| n.0)
    }
    /// Sets another delay the line has room for and forgets what it held.
    pub fn retune(&mut self, delay: usize) {
        self.delay = delay;
        self.next = None;
        self.reset();
    }

    /// Takes over the history of the line this one replaces, whose buffers it
    /// takes when they are large enough. While playing it stays at the delay
    /// that line was at until `move_in` says when to leave it.
    pub fn adopt(&mut self, old: &mut DelayLine, playing: bool) {
        let want = self.delay;
        let m = old.buf[0].len();
        if m == 0 {
            return;
        }
        let now = if playing { old.delay } else { want };
        let from = if playing && old.fade > 0 { old.from } else { now };
        let need = size(want.max(now).max(from));
        if m >= need {
            core::mem::swap(&mut self.buf, &mut old.buf);
            self.at = old.at;
            self.held = old.held;
        } else {
            if self.buf[0].len() < need {
                self.buf = [vec![0.0; need], vec![0.0; need]];
            }
            let n = self.buf[0].len();
            for c in 0..2 {
                for k in 1..=m {
                    self.buf[c][n - k] = old.buf[c][(old.at + m - k) % m];
                }
            }
            self.at = 0;
            self.held = old.held;
        }
        self.delay = now;
        self.from = from;
        self.fade = if playing { old.fade } else { 0 };
        self.next = (playing && now != want).then_some((want, 0));
    }

    /// Whether a move to another delay is waiting.
    pub fn moving(&self) -> Option<usize> {
        self.next.map(|n| n.0)
    }
    /// Samples still to be written before the line holds what its new delay reads.
    pub fn lacks(&self) -> usize {
        self.delay().saturating_sub(self.held)
    }
    /// Moves to the waiting delay in `samples`.
    pub fn move_in(&mut self, samples: usize) {
        if let Some(next) = &mut self.next {
            next.1 = samples;
        }
    }

    pub fn reset(&mut self) {
        for c in &mut self.buf {
            c.fill(0.0);
        }
        if let Some((delay, _)) = self.next.take() {
            self.delay = delay;
        }
        self.fade = 0;
        self.from = self.delay;
        self.held = 0;
    }
    /// Writes one block and reads the delayed block into `out` (left, then right).
    pub fn run(&mut self, input: &[f32; 2 * BLOCK], out: &mut [f32; 2 * BLOCK]) {
        if let Some((delay, wait)) = self.next {
            if wait < BLOCK {
                self.from = self.delay;
                self.delay = delay;
                self.fade = FADE;
                self.next = None;
            } else {
                self.next = Some((delay, wait - BLOCK));
            }
        }
        let len = self.buf[0].len();
        let mask = len - 1;
        // Whole runs are copied; a line is longer than a block, so one wrap at most.
        let head = BLOCK.min(len - self.at);
        for c in 0..2 {
            let part = &input[c * BLOCK..(c + 1) * BLOCK];
            self.buf[c][self.at..self.at + head].copy_from_slice(&part[..head]);
            self.buf[c][..BLOCK - head].copy_from_slice(&part[head..]);
        }
        self.held = (self.held + BLOCK).min(len);
        // History is kept without a delay too, so a later rebuild can delay this path.
        if self.delay == 0 && self.fade == 0 {
            out.copy_from_slice(input);
        } else if self.fade == 0 {
            let from = (self.at + len - self.delay) & mask;
            let head = BLOCK.min(len - from);
            for c in 0..2 {
                let part = &mut out[c * BLOCK..(c + 1) * BLOCK];
                part[..head].copy_from_slice(&self.buf[c][from..from + head]);
                part[head..].copy_from_slice(&self.buf[c][..BLOCK - head]);
            }
        } else {
            for c in 0..2 {
                for i in 0..BLOCK {
                    let read = |d: usize| self.buf[c][(self.at + i + len - d) & mask];
                    let mut v = read(self.delay);
                    let left = self.fade.saturating_sub(i);
                    if left > 0 {
                        let w = left as f32 / FADE as f32;
                        v += (read(self.from) - v) * w;
                    }
                    out[c * BLOCK + i] = v;
                }
            }
            self.fade = self.fade.saturating_sub(BLOCK);
        }
        self.at = (self.at + BLOCK) & mask;
    }
}
