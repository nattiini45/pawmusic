//! Filter design for `paw:eq`: the analog ideal of every band shape, and a digital
//! section that matches its magnitude to within 0.1 dB up to 18 kHz at 48 kHz.
//!
//! Method: poles and zeros of the analog prototype are mapped with z = exp(sT)
//! (impulse invariance / matched z-transform). What that misses near the top of
//! the range is a smooth function, which a short correction filter supplies: its
//! squared magnitude is a cosine polynomial fitted by least squares with
//! Lawson's reweighting (1961), and the minimum-phase taps come from Wilson's
//! spectral factorisation (1969). The pole and zero pair runs as a
//! trapezoidal state-variable filter (Simper; Zavalishin, "The Art of VA Filter
//! Design"), which stays stable while its coefficients move. Shelf and bell
//! prototypes are the textbook analog forms; passes are Butterworth (1930).

use crate::math::{cos, exp, pow, sin, tan, PI};
use crate::tool::RATE;

/// The processor's own square root: exact by the IEEE rules, so every host gets
/// the same bits, and far cheaper than the library's in WebAssembly.
fn sqrt(x: f64) -> f64 {
    x.sqrt()
}

/// Correction taps (order 7).
pub const TAPS: usize = 8;
/// Most sections one band needs: a 48 dB per octave pass.
pub const SECTIONS: usize = 4;
/// The largest gain a band can reach with amount and movement.
pub const LIMIT_DB: f64 = 36.0;
/// The most resonance a shelf takes; above it the curve no longer holds near the top.
const SHELF_Q: f64 = 2.0;
const BUTTERWORTH_Q: f64 = core::f64::consts::FRAC_1_SQRT_2;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Shape {
    Bell,
    PropBell,
    LowShelf,
    HighShelf,
    Tilt,
    BandShelf,
    Notch,
    HighPass,
    LowPass,
    LowPair,
    HighPair,
}

pub const SHAPES: [Shape; 11] = [
    Shape::Bell,
    Shape::PropBell,
    Shape::LowShelf,
    Shape::HighShelf,
    Shape::Tilt,
    Shape::BandShelf,
    Shape::Notch,
    Shape::HighPass,
    Shape::LowPass,
    Shape::LowPair,
    Shape::HighPair,
];

impl Shape {
    /// Shapes with a gain; the others are filters that only remove.
    pub fn has_gain(self) -> bool {
        !matches!(self, Shape::Notch | Shape::HighPass | Shape::LowPass)
    }
}

/// Everything that fixes a band's curve.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Band {
    pub shape: Shape,
    pub hz: f64,
    /// Gain after amount and movement.
    pub db: f64,
    pub q: f64,
    /// Pass order, 1 to 8 (6 to 48 dB per octave).
    pub order: usize,
    /// The cut of a shelf pair, a positive number.
    pub cut_db: f64,
}

/// One analog section: (b2 s² + b1 s + b0) / (a2 s² + a1 s + a0), s in units of
/// 2 pi `hz`.
#[derive(Clone, Copy, Default, Debug)]
pub struct Analog {
    pub b: [f64; 3],
    pub a: [f64; 3],
    pub hz: f64,
}

impl Analog {
    /// Squared magnitude at `f` Hz.
    #[inline]
    pub fn power(&self, f: f64) -> f64 {
        let x = f / self.hz;
        let x2 = x * x;
        let n = self.b[0] - self.b[2] * x2;
        let d = self.a[0] - self.a[2] * x2;
        (n * n + self.b[1] * self.b[1] * x2) / (d * d + self.a[1] * self.a[1] * x2)
    }
}

fn shelf(high: bool, hz: f64, db: f64, q: f64) -> Analog {
    let a = pow(10.0, db / 40.0);
    let r = sqrt(a) / q;
    if high {
        Analog { b: [a, a * r, a * a], a: [a, r, 1.0], hz }
    } else {
        Analog { b: [a * a, a * r, a], a: [1.0, r, a], hz }
    }
}

fn bell(hz: f64, db: f64, q: f64) -> Analog {
    let a = pow(10.0, db / 40.0);
    Analog { b: [1.0, a / q, 1.0], a: [1.0, 1.0 / (a * q), 1.0], hz }
}

/// The width a proportional bell uses: narrower as it does more. At 12 dB it is
/// the set Q, near 0 dB half of it, at 24 dB one and a half times it.
pub fn proportional_q(q: f64, db: f64) -> f64 {
    q * (0.5 + db.abs() / 24.0)
}

/// The analog ideal of a band as sections in series. Returns how many.
pub fn sections(band: &Band, out: &mut [Analog; SECTIONS]) -> usize {
    let hz = band.hz;
    let q = band.q;
    let db = band.db;
    match band.shape {
        Shape::Bell => {
            out[0] = bell(hz, db, q);
            1
        }
        Shape::PropBell => {
            out[0] = bell(hz, db, proportional_q(q, db));
            1
        }
        Shape::LowShelf => {
            out[0] = shelf(false, hz, db, q.min(SHELF_Q));
            1
        }
        Shape::HighShelf => {
            out[0] = shelf(true, hz, db, q.min(SHELF_Q));
            1
        }
        Shape::Tilt => {
            // First order: -db/2 far below the pivot, +db/2 far above it.
            let g = pow(10.0, db / 40.0);
            out[0] = Analog { b: [1.0, g, 0.0], a: [g, 1.0, 0.0], hz };
            1
        }
        Shape::BandShelf => {
            // A flat top between two shelf edges; Q sets the distance between them.
            let x = 1.0 / (2.0 * q);
            let half = x + sqrt(x * x + 1.0);
            out[0] = shelf(true, (hz / half).max(5.0), db, BUTTERWORTH_Q);
            out[1] = shelf(true, (hz * half).min(22000.0), -db, BUTTERWORTH_Q);
            2
        }
        Shape::Notch => {
            out[0] = Analog { b: [1.0, 0.0, 1.0], a: [1.0, 1.0 / q, 1.0], hz };
            1
        }
        Shape::HighPass | Shape::LowPass => {
            let n = band.order.clamp(1, 8);
            let high = band.shape == Shape::HighPass;
            let pairs = n / 2;
            for k in 0..pairs {
                // Butterworth pole pairs, the sharpest last; Q scales that one.
                let angle = PI * (2 * (pairs - 1 - k) + 1) as f64 / (2 * n) as f64;
                let mut sq = 1.0 / (2.0 * sin(angle));
                if k == pairs - 1 {
                    sq *= q / BUTTERWORTH_Q;
                }
                let b = if high { [0.0, 0.0, 1.0] } else { [1.0, 0.0, 0.0] };
                out[k] = Analog { b, a: [1.0, 1.0 / sq, 1.0], hz };
            }
            if n % 2 == 1 {
                let b = if high { [0.0, 1.0, 0.0] } else { [1.0, 0.0, 0.0] };
                out[pairs] = Analog { b, a: [1.0, 1.0, 0.0], hz };
            }
            pairs + n % 2
        }
        Shape::LowPair => {
            // A boost and a cut on the same low end, the cut a little higher, so
            // they interact: a lift at the bottom and a dip above it.
            out[0] = shelf(false, hz, db, 0.5);
            out[1] = shelf(false, (hz * 3.0).min(20000.0), -band.cut_db, 0.5);
            2
        }
        Shape::HighPair => {
            out[0] = shelf(true, hz, db, 0.5);
            out[1] = shelf(true, (hz * 2.0).min(22000.0), -band.cut_db, 0.5);
            2
        }
    }
}

/// Squared magnitude of the analog ideal of a whole band at `f` Hz.
pub fn ideal_power(list: &[Analog], f: f64) -> f64 {
    list.iter().fold(1.0, |p, s| p * s.power(f))
}

/// One digital section: a state-variable filter and its correction taps.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Section {
    pub g: f64,
    pub k: f64,
    pub mh: f64,
    pub mb: f64,
    pub ml: f64,
    pub taps: [f64; TAPS],
    /// How many taps count; the rest are zero. One is a plain gain.
    pub len: usize,
}

impl Section {
    /// Passes everything through unchanged.
    pub const THROUGH: Section = Section { g: 0.1, k: 1.0, mh: 1.0, mb: 1.0, ml: 1.0, taps: [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], len: 1 };

    /// The same poles with nothing changed, so a band can fade out without a step.
    pub fn open(&self) -> Section {
        Section { g: self.g, k: self.k, mh: 1.0, mb: self.k, ml: 1.0, taps: Section::THROUGH.taps, len: 1 }
    }

    pub fn is_through(&self) -> bool {
        self.mh == 1.0 && self.mb == self.k && self.ml == 1.0 && self.taps == Section::THROUGH.taps
    }

    /// `*self = *o`, one value at a time: a plain copy of this size leaves
    /// WebAssembly for a library call, which costs far more than the copy.
    #[inline(always)]
    pub fn take(&mut self, o: &Section) {
        self.g = o.g;
        self.k = o.k;
        self.mh = o.mh;
        self.mb = o.mb;
        self.ml = o.ml;
        for i in 0..TAPS {
            self.taps[i] = o.taps[i];
        }
        self.len = o.len;
    }

    /// Becomes the section at fraction `t` of the way from `a` to `b`.
    #[inline(always)]
    pub fn set_between(&mut self, a: &Section, b: &Section, t: f64) {
        let m = |x: f64, y: f64| x + (y - x) * t;
        self.g = m(a.g, b.g);
        self.k = m(a.k, b.k);
        self.mh = m(a.mh, b.mh);
        self.mb = m(a.mb, b.mb);
        self.ml = m(a.ml, b.ml);
        for i in 0..TAPS {
            self.taps[i] = m(a.taps[i], b.taps[i]);
        }
        self.len = a.len.max(b.len);
    }

    /// Complex response (re, im) at `f` Hz of exactly what runs.
    pub fn response(&self, f: f64) -> (f64, f64) {
        let w = 2.0 * PI * (f / RATE).clamp(0.0, 0.4999999);
        // The trapezoidal filter sees s = j tan(w/2) / g.
        let x = tan(w * 0.5) / self.g;
        let pole = divide((self.ml - self.mh * x * x, self.mb * x), (1.0 - x * x, self.k * x));
        let mut fir = (0.0, 0.0);
        for (n, &t) in self.taps.iter().enumerate() {
            let a = w * n as f64;
            fir.0 += t * cos(a);
            fir.1 -= t * sin(a);
        }
        times(pole, fir)
    }
}

pub fn times(a: (f64, f64), b: (f64, f64)) -> (f64, f64) {
    (a.0 * b.0 - a.1 * b.1, a.0 * b.1 + a.1 * b.0)
}

fn divide(a: (f64, f64), b: (f64, f64)) -> (f64, f64) {
    let d = b.0 * b.0 + b.1 * b.1;
    ((a.0 * b.0 + a.1 * b.1) / d, (a.1 * b.0 - a.0 * b.1) / d)
}

/// The monic polynomial 1 + c1 z^-1 + c2 z^-2 whose roots are exp(s T) for the
/// roots s of c[2] s² + c[1] s + c[0].
fn matched(c: &[f64; 3], theta: f64) -> [f64; 3] {
    if c[2] == 0.0 {
        if c[1] == 0.0 {
            return [1.0, 0.0, 0.0];
        }
        return [1.0, -exp(-c[0] / c[1] * theta), 0.0];
    }
    let disc = c[1] * c[1] - 4.0 * c[2] * c[0];
    if disc >= 0.0 {
        let root = sqrt(disc);
        let q = -0.5 * (c[1] + if c[1] >= 0.0 { root } else { -root });
        let (r1, r2) = if q == 0.0 { (0.0, 0.0) } else { (q / c[2], c[0] / q) };
        let (z1, z2) = (exp(r1 * theta), exp(r2 * theta));
        [1.0, -(z1 + z2), z1 * z2]
    } else {
        let re = -c[1] / (2.0 * c[2]);
        let im = sqrt(-disc) / (2.0 * c[2]).abs();
        let r = exp(re * theta);
        [1.0, -2.0 * r * cos(im * theta), r * r]
    }
}

const ACROSS: usize = 20;
const NEAR: usize = 9;
const POINTS: usize = 2 * ACROSS + NEAR + 1;
/// The fit counts fully up to here.
const TOP: f64 = 18500.0;
const ROUNDS: usize = 3;

/// Frequencies that do not depend on the band, with their cosines.
#[derive(Clone)]
pub struct Designer {
    fixed: [(f64, [f64; 2]); 2 * ACROSS + 1],
}

fn unit(f: f64) -> [f64; 2] {
    let w = 2.0 * PI * f / RATE;
    [cos(w), sin(w)]
}

impl Default for Designer {
    fn default() -> Designer {
        let mut fixed = [(0.0, [0.0; 2]); 2 * ACROSS + 1];
        let ratio = pow(TOP / 20.0, 1.0 / (ACROSS - 1) as f64);
        let mut g = 20.0;
        for i in 0..ACROSS {
            let lin = 50.0 + (TOP - 50.0) * i as f64 / (ACROSS - 1) as f64;
            fixed[2 * i] = (lin, unit(lin));
            fixed[2 * i + 1] = (g, unit(g));
            g *= ratio;
        }
        let above = (TOP + RATE * 0.5) * 0.5;
        fixed[2 * ACROSS] = (above, unit(above));
        Designer { fixed }
    }
}

impl Designer {
    /// The digital section for one analog section.
    pub fn section(&self, analog: &Analog) -> Section {
        let theta = 2.0 * PI * analog.hz / RATE;
        let a = matched(&analog.a, theta);
        let b = matched(&analog.b, theta);
        // What the mapping misses, as a ratio of squared magnitudes.
        let mut rows = [[0.0f64; TAPS]; POINTS];
        let mut ratio = [0.0f64; POINTS];
        let mut weight = [0.0f64; POINTS];
        let mut count = 0;
        let mut add = |f: f64, z: [f64; 2], w: f64| {
            let (c1, s1) = (z[0], z[1]);
            let (c2, s2) = (2.0 * c1 * c1 - 1.0, 2.0 * s1 * c1);
            let power = |p: &[f64; 3]| {
                let re = p[0] + p[1] * c1 + p[2] * c2;
                let im = p[1] * s1 + p[2] * s2;
                re * re + im * im
            };
            let want = analog.power(f);
            let have = power(&b) / power(&a);
            if !(want > 1e-20 && have > 1e-20) {
                return;
            }
            ratio[count] = want / have;
            let (mut last, mut now) = (c1, 1.0);
            for k in 0..TAPS {
                rows[count][k] = now;
                let next = 2.0 * c1 * now - last;
                last = now;
                now = next;
            }
            weight[count] = w;
            count += 1;
        };
        for (i, &(f, z)) in self.fixed.iter().enumerate() {
            add(f, z, if i == 2 * ACROSS { 0.02 } else { 1.0 });
        }
        let mut near = 0.7 * analog.hz;
        for _ in 0..NEAR {
            let f = near.clamp(20.0, TOP);
            add(f, unit(f), 1.0);
            near *= 1.0905077326652577; // eight steps up to 1.4 times
        }
        let mut c = [0.0f64; TAPS];
        for _ in 0..ROUNDS {
            c = least_squares(&rows, &ratio, &weight, count);
            let mut errors = [0.0f64; POINTS];
            let mut worst = 1e-15f64;
            for i in 0..count {
                let v: f64 = (0..TAPS).map(|k| rows[i][k] * c[k]).sum();
                errors[i] = (v / ratio[i] - 1.0).abs();
                worst = worst.max(errors[i]);
            }
            let mut total = 0.0;
            for i in 0..count {
                weight[i] *= 0.3 + errors[i] / worst;
                total += weight[i];
            }
            for w in weight.iter_mut().take(count) {
                *w *= count as f64 / total.max(1e-30);
            }
        }
        let taps = factor(&c).unwrap_or_else(|| {
            let mut t = [0.0; TAPS];
            t[0] = sqrt(if count > 0 { ratio[1].max(0.0) } else { 1.0 });
            t
        });
        svf(&a, &b, taps)
    }

    /// All sections of a band; the ones it does not need pass through.
    pub fn band(&self, band: &Band) -> ([Section; SECTIONS], usize) {
        let mut analog = [Analog::default(); SECTIONS];
        let n = sections(band, &mut analog);
        let mut out = [Section::THROUGH; SECTIONS];
        for i in 0..n {
            // A section whose zeros are its poles changes nothing; keep it exact.
            out[i] = if analog[i].b == analog[i].a {
                let a = matched(&analog[i].a, 2.0 * PI * analog[i].hz / RATE);
                svf(&a, &a, Section::THROUGH.taps).open()
            } else {
                self.section(&analog[i])
            };
        }
        (out, n)
    }
}

/// What a band may lose by leaving its last taps out, as a share of the first:
/// 0.003 dB. Low bands need no more than a gain, which makes them cheap to run.
const SPARE: f64 = 3e-4;

/// Cuts the taps that do not matter.
fn trim(mut taps: [f64; TAPS]) -> ([f64; TAPS], usize) {
    let spare = SPARE * taps[0].abs();
    let (mut len, mut tail) = (TAPS, 0.0);
    while len > 1 && tail + taps[len - 1].abs() <= spare {
        tail += taps[len - 1].abs();
        len -= 1;
        taps[len] = 0.0;
    }
    (taps, len)
}

/// Writes B(z)/A(z) as state-variable poles and output mix.
fn svf(a: &[f64; 3], b: &[f64; 3], taps: [f64; TAPS]) -> Section {
    let low = 1.0 + a[1] + a[2];
    let high = 1.0 - a[1] + a[2];
    let g = sqrt(low / high);
    let d = 4.0 / high;
    let k = (1.0 - a[2]) * 0.5 * d / g;
    let beta = [b[0] * d, b[1] * d, b[2] * d];
    let (taps, len) = trim(taps);
    Section {
        g,
        k,
        mh: (beta[0] - beta[1] + beta[2]) * 0.25,
        mb: (beta[0] - beta[2]) / (2.0 * g),
        ml: (beta[0] + beta[1] + beta[2]) / (4.0 * g * g),
        taps,
        len,
    }
}

/// Least squares of weight * (rows · c / ratio - 1), by the normal equations
/// with scaled columns.
fn least_squares(rows: &[[f64; TAPS]; POINTS], ratio: &[f64; POINTS], weight: &[f64; POINTS], count: usize) -> [f64; TAPS] {
    let mut n = [[0.0f64; TAPS + 1]; TAPS];
    for i in 0..count {
        let s = weight[i] / ratio[i];
        let mut row = [0.0f64; TAPS];
        for k in 0..TAPS {
            row[k] = rows[i][k] * s;
        }
        for k in 0..TAPS {
            for j in k..TAPS {
                n[k][j] += row[k] * row[j];
            }
            n[k][TAPS] += row[k] * weight[i];
        }
    }
    let mut scale = [0.0f64; TAPS];
    for k in 0..TAPS {
        scale[k] = 1.0 / sqrt(n[k][k].max(1e-300));
    }
    for k in 0..TAPS {
        for j in k..TAPS {
            n[k][j] *= scale[k] * scale[j];
            n[j][k] = n[k][j];
        }
        n[k][TAPS] *= scale[k];
        // A trace of damping keeps a nearly flat fit from blowing up.
        n[k][k] += 1e-13;
    }
    let mut c = solve(&mut n).unwrap_or([0.0; TAPS]);
    for k in 0..TAPS {
        c[k] *= scale[k];
    }
    c
}

/// Minimum-phase taps whose squared magnitude is c0 + c1 cos w + c2 cos 2w + …
/// (Wilson's Newton iteration).
fn factor(c: &[f64; TAPS]) -> Option<[f64; TAPS]> {
    let mut r = *c;
    for v in r.iter_mut().skip(1) {
        *v *= 0.5;
    }
    if !(r[0] > 0.0) {
        return None;
    }
    let mut a = [0.0f64; TAPS];
    a[0] = sqrt(r[0]);
    for _ in 0..40 {
        let mut m = [[0.0f64; TAPS + 1]; TAPS];
        for k in 0..TAPS {
            let value: f64 = (0..TAPS - k).map(|j| a[j] * a[j + k]).sum();
            m[k][TAPS] = r[k] + value;
            for j in 0..TAPS {
                if j + k < TAPS {
                    m[k][j] += a[j + k];
                }
                if j >= k {
                    m[k][j] += a[j - k];
                }
            }
        }
        let next = solve(&mut m)?;
        let change: f64 = (0..TAPS).map(|k| (next[k] - a[k]).abs()).sum();
        a = next;
        if change < 1e-12 {
            break;
        }
    }
    // It must reproduce the spectrum it was given.
    for k in 0..TAPS {
        let value: f64 = (0..TAPS - k).map(|j| a[j] * a[j + k]).sum();
        if !((value - r[k]).abs() <= 1e-6 * r[0]) {
            return None;
        }
    }
    Some(a)
}

fn solve(m: &mut [[f64; TAPS + 1]; TAPS]) -> Option<[f64; TAPS]> {
    for col in 0..TAPS {
        let pivot = (col..TAPS).max_by(|&a, &b| m[a][col].abs().total_cmp(&m[b][col].abs()))?;
        if !(m[pivot][col].abs() > 1e-300) {
            return None;
        }
        m.swap(col, pivot);
        for row in (col + 1)..TAPS {
            let f = m[row][col] / m[col][col];
            for j in col..=TAPS {
                m[row][j] -= f * m[col][j];
            }
        }
    }
    let mut x = [0.0f64; TAPS];
    for k in (0..TAPS).rev() {
        let rest: f64 = ((k + 1)..TAPS).map(|j| m[k][j] * x[j]).sum();
        x[k] = (m[k][TAPS] - rest) / m[k][k];
    }
    Some(x)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::{lin_to_db, log10};

    /// Worst miss in dB against the analog ideal from 10 Hz to 18 kHz, where the
    /// ideal is above -50 dB.
    fn miss(band: &Band, digital: impl Fn(f64) -> f64) -> (f64, f64) {
        let mut analog = [Analog::default(); SECTIONS];
        let n = sections(band, &mut analog);
        let mut worst = (0.0, 0.0);
        let mut freqs: Vec<f64> = (0..600).map(|i| 10.0 * pow(1800.0, i as f64 / 599.0)).collect();
        freqs.extend((0..200).map(|i| band.hz * pow(1.6, i as f64 / 199.0 - 0.5)).filter(|&f| f <= 18000.0));
        for f in freqs {
            let want = ideal_power(&analog[..n], f);
            if want < 1e-5 {
                continue;
            }
            let e = (lin_to_db(digital(f)) - 10.0 * log10(want)).abs();
            if e > worst.0 {
                worst = (e, f);
            }
        }
        worst
    }

    fn run(designer: &Designer, band: &Band) -> (f64, f64) {
        let (s, _) = designer.band(band);
        miss(band, |f| {
            let h = s.iter().fold((1.0, 0.0), |h, s| times(h, s.response(f)));
            sqrt(h.0 * h.0 + h.1 * h.1)
        })
    }

    fn grid() -> Vec<Band> {
        let mut out = Vec::new();
        for shape in SHAPES {
            for hz in [10.0, 25.0, 60.0, 200.0, 1000.0, 3000.0, 6000.0, 9000.0, 12000.0, 14000.0, 16000.0, 18000.0, 20000.0] {
                for q in [0.1, 0.707, 2.0, 8.0, 40.0] {
                    for db in [-36.0, -18.0, -6.0, 6.0, 18.0, 36.0] {
                        for order in [1, 2, 3, 4, 7, 8] {
                            let pass = matches!(shape, Shape::HighPass | Shape::LowPass);
                            if !pass && order != 2 {
                                continue;
                            }
                            if !shape.has_gain() && db != 6.0 {
                                continue;
                            }
                            if matches!(shape, Shape::LowShelf | Shape::HighShelf) && q > 2.0 {
                                continue;
                            }
                            if matches!(shape, Shape::Tilt | Shape::LowPair | Shape::HighPair) && q != 0.707 {
                                continue;
                            }
                            out.push(Band { shape, hz, db, q, order, cut_db: 12.0 });
                        }
                    }
                }
            }
        }
        out
    }

    #[test]
    fn every_shape_follows_its_analog_ideal_to_18_khz() {
        let designer = Designer::default();
        let mut worst: Vec<(Shape, f64, Band, f64)> = Vec::new();
        for band in grid() {
            let (e, at) = run(&designer, &band);
            match worst.iter_mut().find(|w| w.0 == band.shape) {
                Some(w) if e > w.1 => *w = (band.shape, e, band, at),
                Some(_) => {}
                None => worst.push((band.shape, e, band, at)),
            }
        }
        for w in &worst {
            println!("{:?}: {:.4} dB at {:.0} Hz for hz {} db {} q {} order {}", w.0, w.1, w.3, w.2.hz, w.2.db, w.2.q, w.2.order);
        }
        println!("{} curves", grid().len());
        assert!(worst.iter().all(|w| w.1 <= 0.1), "{worst:?}");
    }

    /// Settings between the grid points, over the whole range of every control.
    /// It caught shelves with a high Q leaving their curve near the top.
    #[test]
    fn settings_drawn_at_random_stay_on_their_curve() {
        let designer = Designer::default();
        let mut z = 12345u64;
        let mut next = move || {
            z ^= z << 13;
            z ^= z >> 7;
            z ^= z << 17;
            (z % 1_000_000) as f64 / 1_000_000.0
        };
        let mut worst = 0.0f64;
        for _ in 0..10000 {
            let shape = SHAPES[(next() * 11.0) as usize % 11];
            let band = Band { shape, hz: 10.0 * pow(2000.0, next()), db: -36.0 + 72.0 * next(), q: 0.1 * pow(400.0, next()), order: 1 + (next() * 8.0) as usize % 8, cut_db: 30.0 * next() };
            let e = run(&designer, &band).0;
            worst = worst.max(e);
            assert!(e <= 0.1, "{e:.3} dB for {band:?}");
        }
        println!("random settings: {worst:.4} dB");
    }

    /// A moving band runs between designs half a dB apart; that stays on the
    /// curve too, and designs 18 dB apart would not.
    #[test]
    fn a_moving_band_between_two_designs_stays_on_its_curve() {
        let designer = Designer::default();
        let between = |band: Band, step: f64| {
            let at = |db: f64| designer.band(&Band { db, ..band }).0;
            let (a, b) = (at(band.db - step * 0.5), at(band.db + step * 0.5));
            miss(&band, |f| {
                let mut h = (1.0, 0.0);
                for i in 0..SECTIONS {
                    let mut mid = a[i];
                    mid.set_between(&a[i], &b[i], 0.5);
                    h = times(h, mid.response(f));
                }
                sqrt(h.0 * h.0 + h.1 * h.1)
            })
            .0
        };
        let mut worst = 0.0f64;
        for shape in SHAPES.into_iter().filter(|s| s.has_gain()) {
            for hz in [30.0, 1000.0, 9000.0, 16000.0, 20000.0] {
                for q in [0.707, 2.0, 8.0] {
                    for db in [-30.25, -10.25, -0.25, 0.25, 6.25, 24.25] {
                        worst = worst.max(between(Band { shape, hz, db, q, order: 2, cut_db: 0.0 }, 0.5));
                    }
                }
            }
        }
        println!("between designs: {worst:.4} dB");
        assert!(worst <= 0.1, "{worst}");
        assert!(between(Band { shape: Shape::Bell, hz: 16000.0, db: 9.0, q: 2.0, order: 2, cut_db: 0.0 }, 18.0) > 0.1);
    }

    /// The check fails on the plain bilinear transform, which narrows a bell
    /// near the top, and on the mapping without its correction.
    #[test]
    fn the_curve_check_fails_on_a_plain_digital_bell() {
        let band = Band { shape: Shape::Bell, hz: 12000.0, db: 9.0, q: 2.0, order: 2, cut_db: 0.0 };
        let cookbook = |f: f64| {
            let a = pow(10.0, band.db / 40.0);
            let w0 = 2.0 * PI * band.hz / RATE;
            let alpha = sin(w0) / (2.0 * band.q);
            let b = [1.0 + alpha * a, -2.0 * cos(w0), 1.0 - alpha * a];
            let den = [1.0 + alpha / a, -2.0 * cos(w0), 1.0 - alpha / a];
            let w = 2.0 * PI * f / RATE;
            let power = |p: [f64; 3]| {
                let re = p[0] + p[1] * cos(w) + p[2] * cos(2.0 * w);
                let im = p[1] * sin(w) + p[2] * sin(2.0 * w);
                re * re + im * im
            };
            sqrt(power(b) / power(den))
        };
        assert!(miss(&band, cookbook).0 > 0.5, "{:?}", miss(&band, cookbook));
        let designer = Designer::default();
        let (mut s, _) = designer.band(&band);
        s[0].taps = Section::THROUGH.taps;
        let uncorrected = |f: f64| {
            let h = s[0].response(f);
            sqrt(h.0 * h.0 + h.1 * h.1)
        };
        assert!(miss(&band, uncorrected).0 > 0.1);
        assert!(run(&designer, &band).0 <= 0.1);
    }
}
