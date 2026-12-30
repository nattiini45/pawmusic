//! Deterministic maths. Every host runs the same WebAssembly, and native tests use
//! the same pure-Rust functions, so nothing depends on a platform maths library.

use core::f64::consts::PI as STD_PI;

pub const PI: f64 = STD_PI;

/// Values far below audibility become exact zero, so no host treats denormals its own way.
#[inline(always)]
pub fn flush(x: f64) -> f64 {
    if x.abs() < 1e-25 { 0.0 } else { x }
}

#[inline(always)]
pub fn flush32(x: f32) -> f32 {
    if x.abs() < 1e-25 { 0.0 } else { x }
}

pub fn sin(x: f64) -> f64 { libm::sin(x) }
pub fn cos(x: f64) -> f64 { libm::cos(x) }
pub fn atan2(y: f64, x: f64) -> f64 { libm::atan2(y, x) }
pub fn tan(x: f64) -> f64 { libm::tan(x) }
pub fn exp(x: f64) -> f64 { libm::exp(x) }
pub fn ln(x: f64) -> f64 { libm::log(x) }
pub fn pow(a: f64, b: f64) -> f64 { libm::pow(a, b) }
pub fn sqrt(x: f64) -> f64 { x.sqrt() }
pub fn log10(x: f64) -> f64 { libm::log10(x) }
pub fn floor(x: f64) -> f64 { libm::floor(x) }
pub fn ceil(x: f64) -> f64 { libm::ceil(x) }
pub fn round(x: f64) -> f64 { libm::round(x) }
/// The angle of `(x, y)` in turns, -0.5 to 0.5.
pub fn atan2_turns(y: f64, x: f64) -> f64 { libm::atan2(y, x) / (2.0 * PI) }

pub fn db_to_lin(db: f64) -> f64 { pow(10.0, db / 20.0) }

pub fn lin_to_db(x: f64) -> f64 { 20.0 * log10(x.max(1e-30)) }

/// Fast log2 from + - * / and bit moves, so every IEEE target gives the same bits.
#[inline(always)]
pub fn log2_fast(x: f64) -> f64 {
    let x = x.max(1e-300);
    let b = x.to_bits();
    let mut e = ((b >> 52) & 0x7ff) as i64 - 1023;
    let mut f = f64::from_bits((b & 0x000f_ffff_ffff_ffff) | 0x3ff0_0000_0000_0000);
    if f > core::f64::consts::SQRT_2 {
        f *= 0.5;
        e += 1;
    }
    let s = (f - 1.0) / (f + 1.0);
    let z = s * s;
    let p = 2.0 + z * (0.6666666666666666 + z * (0.4 + z * (0.2857142857142857 + z * (0.2222222222222222 + z * 0.1818181818181818))));
    e as f64 + s * p * core::f64::consts::LOG2_E
}

/// Fast 2^x, same guarantee as `log2_fast`.
#[inline(always)]
pub fn exp2_fast(x: f64) -> f64 {
    let x = x.clamp(-1000.0, 1000.0);
    let i = (x + 1024.5) as i64 - 1024;
    let r = (x - i as f64) * core::f64::consts::LN_2;
    let p = 1.0 + r * (1.0 + r * (0.5 + r * (0.16666666666666666 + r * (0.041666666666666664 + r * (0.008333333333333333 + r * (0.001388888888888889 + r * 0.0001984126984126984))))));
    p * f64::from_bits(((i + 1023) as u64) << 52)
}

/// dB of a linear amplitude, fast path for per-sample detectors.
#[inline(always)]
pub fn db_fast(x: f64) -> f64 { 6.020599913279624 * log2_fast(x) }

/// Linear amplitude of a dB value, fast path for per-sample gains.
#[inline(always)]
pub fn gain_fast(db: f64) -> f64 { exp2_fast(db * 0.16609640474436813) }

/// One-pole coefficient for a time constant in milliseconds at `rate`.
pub fn time_coef(ms: f64, rate: f64) -> f64 {
    if ms <= 0.0 { 1.0 } else { 1.0 - exp(-1.0 / (ms * 1e-3 * rate)) }
}
