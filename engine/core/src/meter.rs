//! Loudness filter (ITU-R BS.1770, 48 kHz) and peak helpers.

use crate::math::{flush, log10};

/// The two K-weighting stages for one channel.
#[derive(Clone, Copy, Default)]
pub struct KWeight {
    z: [f64; 4],
}

impl KWeight {
    #[inline(always)]
    pub fn tick(&mut self, x: f64) -> f64 {
        // High shelf.
        let y = 1.53512485958697 * x + self.z[0];
        self.z[0] = flush(-2.69169618940638 * x + 1.69065929318241 * y + self.z[1]);
        self.z[1] = flush(1.19839281085285 * x - 0.73248077421585 * y);
        // High pass.
        let v = y + self.z[2];
        self.z[2] = flush(-2.0 * y + 1.99004745483398 * v + self.z[3]);
        self.z[3] = flush(y - 0.99007225036621 * v);
        v
    }
}

/// The same two stages for four signals side by side, so the build can work
/// them as vectors. The arithmetic of each is that of `KWeight`.
#[derive(Clone, Copy, Default)]
pub struct KWeight4 {
    z: [[f64; 4]; 4],
}

impl KWeight4 {
    #[inline(always)]
    pub fn tick(&mut self, x: [f64; 4]) -> [f64; 4] {
        let mut out = [0.0; 4];
        for c in 0..4 {
            let y = 1.53512485958697 * x[c] + self.z[0][c];
            self.z[0][c] = flush(-2.69169618940638 * x[c] + 1.69065929318241 * y + self.z[1][c]);
            self.z[1][c] = flush(1.19839281085285 * x[c] - 0.73248077421585 * y);
            let v = y + self.z[2][c];
            self.z[2][c] = flush(-2.0 * y + 1.99004745483398 * v + self.z[3][c]);
            self.z[3][c] = flush(y - 0.99007225036621 * v);
            out[c] = v;
        }
        out
    }
}

/// Loudness in LUFS of a mean square already summed over both channels.
pub fn lufs(mean_square: f64) -> f64 {
    -0.691 + 10.0 * log10(mean_square.max(1e-30))
}

/// The mean square that reads as `value` LUFS.
pub fn mean_square_of_lufs(value: f64) -> f64 {
    crate::math::pow(10.0, (value + 0.691) / 10.0)
}

/// Sample peak of a piece, ignoring nothing: non-finite counts as full scale.
pub fn peak(x: &[f32]) -> f32 {
    // Four at a time, so the build can work them as vectors.
    let mut top = [0.0f32; 4];
    let mut bad = false;
    let mut chunks = x.chunks_exact(4);
    for four in &mut chunks {
        for k in 0..4 {
            let a = four[k].abs();
            bad |= !(a <= f32::MAX);
            top[k] = if a > top[k] { a } else { top[k] };
        }
    }
    for &v in chunks.remainder() {
        let a = v.abs();
        bad |= !(a <= f32::MAX);
        top[0] = if a > top[0] { a } else { top[0] };
    }
    if bad {
        f32::MAX
    } else {
        top.iter().fold(0.0, |m, &v| m.max(v))
    }
}
