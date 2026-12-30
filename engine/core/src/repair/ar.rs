//! All-pole models of a signal: Burg's method for the coefficients (J. P. Burg,
//! "Maximum entropy spectral analysis", 1967) and least squares filling of
//! missing samples (A. J. E. M. Janssen, R. N. J. Veldhuis and L. B. Vries,
//! "Adaptive interpolation of discrete-time signals that can be modeled as
//! autoregressive processes", IEEE Trans. ASSP 34(2), 1986).

/// Coefficients `a` with `a[0] = 1`, so `sum a[k] x[n-k]` is the prediction error.
pub fn burg(x: &[f64], order: usize) -> Vec<f64> {
    let n = x.len();
    let order = order.min(n.saturating_sub(1));
    let mut a = vec![0.0; order + 1];
    a[0] = 1.0;
    let mut f = x.to_vec();
    let mut b = x.to_vec();
    let whole: f64 = x.iter().map(|v| v * v).sum();
    for m in 0..order {
        let (mut num, mut den) = (0.0, 0.0);
        for i in m + 1..n {
            num += f[i] * b[i - 1];
            den += f[i] * f[i] + b[i - 1] * b[i - 1];
        }
        // Once nothing is left to explain, further terms would only fit rounding.
        let k = if den > 1e-13 * whole && den > 1e-30 { -2.0 * num / den } else { 0.0 };
        let prev = a.clone();
        for i in 1..=m + 1 {
            a[i] = prev[i] + k * prev[m + 1 - i];
        }
        for i in (m + 1..n).rev() {
            let (fi, bi) = (f[i], b[i - 1]);
            f[i] = fi + k * bi;
            b[i] = bi + k * fi;
        }
    }
    a
}

/// Replace the samples of `x` listed in `missing` (ascending) by the values that
/// leave the smallest prediction error under `a`.
pub fn fill(x: &mut [f64], missing: &[usize], a: &[f64]) {
    let m = missing.len();
    let p = a.len() - 1;
    if m == 0 || p == 0 {
        return;
    }
    let mut hole = vec![false; x.len()];
    for &i in missing {
        hole[i] = true;
    }
    // Unknowns closer than `p` share equations: that is how wide the system is.
    let mut width = 0;
    let mut low = 0;
    for j in 0..m {
        while missing[j] - missing[low] > p {
            low += 1;
        }
        width = width.max(j - low);
    }
    let mut g = vec![0.0; m * (width + 1)]; // g[j*(w+1) + d] = G[j][j-d]
    let mut h = vec![0.0; m];
    let first = missing[0];
    let last = missing[m - 1];
    let mut start = 0;
    for n in first.max(p)..(last + p + 1).min(x.len()) {
        let mut known = 0.0;
        for k in 0..=p {
            if !hole[n - k] {
                known += a[k] * x[n - k];
            }
        }
        while start < m && missing[start] + p < n {
            start += 1;
        }
        let mut end = start;
        while end < m && missing[end] <= n {
            end += 1;
        }
        for j in start..end {
            let aj = a[n - missing[j]];
            h[j] -= aj * known;
            for i in j.saturating_sub(width).max(start)..=j {
                g[j * (width + 1) + (j - i)] += aj * a[n - missing[i]];
            }
        }
    }
    // Banded Cholesky, with a small ridge so a silent neighbourhood stays silent.
    for j in 0..m {
        g[j * (width + 1)] *= 1.0 + 1e-9;
        g[j * (width + 1)] += 1e-9;
    }
    for j in 0..m {
        for i in j.saturating_sub(width)..=j {
            let mut sum = g[j * (width + 1) + (j - i)];
            for k in j.saturating_sub(width)..i {
                if i - k <= width {
                    sum -= g[j * (width + 1) + (j - k)] * g[i * (width + 1) + (i - k)];
                }
            }
            if i == j {
                g[j * (width + 1)] = sum.max(1e-12).sqrt();
            } else {
                g[j * (width + 1) + (j - i)] = sum / g[i * (width + 1)];
            }
        }
    }
    for j in 0..m {
        for i in j.saturating_sub(width)..j {
            h[j] -= g[j * (width + 1) + (j - i)] * h[i];
        }
        h[j] /= g[j * (width + 1)];
    }
    for j in (0..m).rev() {
        for i in j + 1..(j + width + 1).min(m) {
            h[j] -= g[i * (width + 1) + (i - j)] * h[i];
        }
        h[j] /= g[j * (width + 1)];
    }
    for (j, &i) in missing.iter().enumerate() {
        x[i] = h[j];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_gap_in_a_sine_is_filled_from_both_sides() {
        // Two tones and a little noise, as any recording has.
        let x: Vec<f64> = (0..600).map(|i| crate::math::sin(i as f64 * 0.11) + 0.3 * crate::math::sin(i as f64 * 0.37) + 1e-3 * (((i * 7919) % 1009) as f64 / 1009.0 - 0.5)).collect();
        let missing: Vec<usize> = (280..330).collect();
        let worst = |a: &[f64]| {
            let mut y = x.clone();
            for &i in &missing {
                y[i] = 0.0;
            }
            fill(&mut y, &missing, a);
            missing.iter().map(|&i| (y[i] - x[i]).abs()).fold(0.0, f64::max)
        };
        let a = burg(&x[..280], 32);
        assert!(worst(&a) < 0.02, "{}", worst(&a));
        // A model of nothing leaves the hole empty, and the check sees it.
        assert!(worst(&[1.0, 0.0, 0.0]) > 0.5);
    }
}
