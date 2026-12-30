//! Tells a note's own harmonics from ringing, for `paw:smooth`.
//!
//! The pitch is found from the peaks of the spectrum with a harmonic sieve
//! (H. Duifhuis, L. Willems and R. Sluyter, "Measurement of pitch in speech",
//! JASA 71(6), 1982), peaks placed by parabolic interpolation (J. Smith and
//! X. Serra, "PARSHL", ICMC 1987). When a frame is one note, each harmonic is
//! compared with the envelope through the harmonics beside it, not with the gaps
//! between them, and may stand out by as much as one resonance of a vocal tract
//! makes it (G. Fant, "Acoustic Theory of Speech Production", 1960): a ringing
//! narrower than that is lowered, a formant is not. What lies between the
//! harmonics is compared with the harmonics around it.
//!
//! Where the frame is not clearly one note (noise, a whistle beside it, two
//! notes) nothing here applies.

use super::{smoothstep, BINS, BIN_HZ};
use crate::math::db_fast;

/// Strongest peaks looked at.
const PEAKS: usize = 40;
/// Harmonics looked at, enough for the lowest pitch up to 20 kHz.
const HARMONICS: usize = 320;
const LOWEST: f64 = 70.0;
const HIGHEST: f64 = 1150.0;
/// The bandwidth of a vocal-tract resonance taken as the narrowest that is
/// natural: this much at 0 Hz and this share of its frequency more.
const FORMANT_HZ: f64 = 40.0;
const FORMANT_SHARE: f64 = 0.05;
/// Sung formants are sharper than that now and then: this much more is let
/// stand, and of what is still over only this share is cut. Set on recorded
/// singing, half of it held back to confirm.
const SPARE_DB: f64 = 2.0;
const CUT_SHARE: f64 = 0.7;
/// How much of the certainty stays per frame while the pitch stays.
const HELD: f64 = 0.93;
/// How much of the shield stays per frame between notes.
const SHIELD: f64 = 0.98;

#[derive(Clone, Copy)]
struct Peak {
    hz: f64,
    power: f64,
    amplitude: f64,
}

struct Found {
    f0: f64,
    /// Share of the peaks' power that sits on the harmonics.
    share: f64,
    /// How many of the lowest eight harmonics were found.
    got: u32,
}

pub struct Voice {
    f0: f64,
    /// How surely the frame is one note, from 0 to 1.
    certain: f64,
    /// The same once the pitch has stayed for a frame: how far `over` counts.
    /// A frame across two notes can read as a third one.
    pub sure: f64,
    /// How much the plain comparison holds back: `certain`, fading more slowly
    /// than it where one note passes into the next.
    pub shield: f64,
    /// Level in dB of each harmonic.
    partial: [f64; HARMONICS],
    /// For each bin, by how many dB it stands out of the note.
    pub over: [f64; BINS],
    covered: [bool; BINS],
}

fn bin(hz: f64) -> usize {
    (hz / BIN_HZ + 0.5) as usize
}

fn strongest(x: &[f64]) -> f64 {
    x.iter().fold(0.0, |m, &v| if v > m { v } else { m })
}

/// The strongest peaks of `power`, strongest first.
fn peaks(power: &[f64; BINS], out: &mut [Peak; PEAKS]) -> usize {
    let least = strongest(power) * 3e-5;
    let mut at = [(0.0f64, 0usize); PEAKS];
    let (mut n, mut weakest) = (0, 0);
    for k in 1..BINS - 1 {
        let p = power[k];
        if !(p > power[k - 1] && p >= power[k + 1] && p > least) {
            continue;
        }
        if n < PEAKS {
            at[n] = (p, k);
            n += 1;
        } else if p > at[weakest].0 {
            at[weakest] = (p, k);
        } else {
            continue;
        }
        if n == PEAKS {
            weakest = (0..PEAKS).fold(0, |w, i| if at[i].0 < at[w].0 { i } else { w });
        }
    }
    at[..n].sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
    for (o, &(p, k)) in out.iter_mut().zip(&at[..n]) {
        let db = |v: f64| 0.5 * db_fast(v.max(1e-30));
        let (a, b, c) = (db(power[k - 1]), db(p), db(power[k + 1]));
        let shift = 0.5 * (a - c) / (a - 2.0 * b + c - 1e-12);
        *o = Peak { hz: (k as f64 + shift) * BIN_HZ, power: p, amplitude: p.sqrt() };
    }
    n
}

/// How far from a harmonic of `f0` a peak may sit. Vibrato moves the high ones
/// within a frame, so this grows with frequency.
fn harmonic_of(peak: &Peak, f0: f64) -> Option<u32> {
    let h = (peak.hz / f0 + 0.5) as u32;
    let near = (0.07 * peak.hz).clamp(0.6 * BIN_HZ, 0.25 * f0);
    (h >= 1 && (peak.hz - h as f64 * f0).abs() <= near).then_some(h)
}

/// The pitch whose harmonics explain the peaks best.
fn pitch(peaks: &[Peak]) -> Option<Found> {
    if peaks.len() < 2 {
        return None;
    }
    let top = peaks.iter().fold(0.0f64, |m, p| if p.hz > m { p.hz } else { m });
    let (all, power) = peaks.iter().fold((0.0, 0.0), |(a, p), q| (a + q.amplitude, p + q.power));
    let (mut best, mut chosen) = (0.0, 0.0);
    let mut found = Found { f0: 0.0, share: 0.0, got: 0 };
    for peak in peaks.iter().take(8) {
        for divide in 1..=6 {
            let c = peak.hz / divide as f64;
            if !(LOWEST..=HIGHEST).contains(&c) {
                continue;
            }
            let n = (((top + c / 2.0).min(20000.0) / c) as u32).min(8);
            let (mut amplitude, mut on, mut estimate, mut seen) = (0.0, 0.0, 0.0, 0u32);
            for q in peaks {
                if let Some(h) = harmonic_of(q, c) {
                    amplitude += q.amplitude;
                    on += q.power;
                    estimate += q.amplitude * q.hz / h as f64;
                    if h <= n {
                        seen |= 1 << h;
                    }
                }
            }
            if amplitude == 0.0 {
                continue;
            }
            let got = seen.count_ones();
            let score = amplitude / all * (0.4 + 0.6 * got as f64 / n.max(1) as f64);
            if score > best + 0.02 || (score > best - 0.02 && c > chosen) {
                (best, chosen) = (score, c);
                found = Found { f0: estimate / amplitude, share: on / power, got };
            }
        }
    }
    if chosen == 0.0 {
        return None;
    }
    // A pitch whose sound sits only on every k-th multiple is k times too low.
    let (total, on_total) = peaks.iter().filter(|q| harmonic_of(q, chosen).is_some()).fold((0.0, 0.0), |(a, p), q| (a + q.amplitude, p + q.power));
    for k in (2..=7u32).rev() {
        if chosen * k as f64 > HIGHEST {
            continue;
        }
        let (mut amplitude, mut power, mut estimate, mut first) = (0.0, 0.0, 0.0, false);
        for q in peaks {
            if let Some(h) = harmonic_of(q, chosen).filter(|h| h % k == 0) {
                amplitude += q.amplitude;
                power += q.power;
                estimate += q.amplitude * q.hz / h as f64 * k as f64;
                first |= h == k;
            }
        }
        // Many faint peaks of breath add up in amplitude, hardly in power.
        if amplitude >= 0.93 * total || (first && power >= 0.985 * on_total) {
            found.f0 = estimate / amplitude;
            break;
        }
    }
    Some(found)
}

/// Whether most of the lowest harmonics that are heard stand apart from the
/// gaps beside them.
fn separate(power: &[f64; BINS], f0: f64) -> bool {
    let n = (((24000.0 - f0) / f0) as usize).min(8);
    let audible_from = strongest(power) * 3.2e-5;
    let reach = bin(0.1 * f0).max(1);
    let (mut good, mut audible) = (0, 0);
    for h in 1..=n {
        let at = bin(h as f64 * f0);
        let level = strongest(&power[at.saturating_sub(reach).min(BINS)..(at + reach + 1).min(BINS)]);
        if level <= audible_from {
            continue;
        }
        audible += 1;
        // 6 dB above the gap on both sides.
        let gap = |hz: f64| power[bin(hz).min(BINS - 1)] * 3.98;
        good += (level > gap((h as f64 - 0.5) * f0) && level > gap((h as f64 + 0.5) * f0)) as usize;
    }
    good >= 2 && good * 5 >= audible * 3
}

fn stayed(f0: f64, before: f64) -> bool {
    (f0 / before - 1.0).abs() < 0.09
}

impl Voice {
    pub fn new() -> Self {
        Voice { f0: 0.0, certain: 0.0, sure: 0.0, shield: 0.0, partial: [0.0; HARMONICS], over: [0.0; BINS], covered: [false; BINS] }
    }

    pub fn forget(&mut self) {
        self.f0 = 0.0;
        self.certain = 0.0;
        self.sure = 0.0;
        self.shield = 0.0;
    }

    /// Reads the pitch of a frame from its power per bin.
    pub fn listen(&mut self, power: &[f64; BINS]) {
        let mut at = [Peak { hz: 0.0, power: 0.0, amplitude: 0.0 }; PEAKS];
        let n = peaks(power, &mut at);
        let found = pitch(&at[..n]);
        let (mut f0, mut sure) = (0.0, 0.0);
        if let Some(found) = &found {
            if found.got >= 2 && separate(power, found.f0) {
                f0 = found.f0;
                sure = smoothstep((found.share - 0.65) / 0.15);
            }
            // Wide vibrato splits a harmonic in two for a few frames. While the
            // pitch stays, so does most of what was known.
            if self.certain > 0.0 && stayed(found.f0, self.f0) && self.certain * HELD > sure {
                f0 = found.f0;
                sure = self.certain * HELD;
            }
        }
        if sure < 0.05 {
            (f0, sure) = (0.0, 0.0);
        }
        self.sure = if self.certain > 0.0 && stayed(f0, self.f0) { sure } else { 0.0 };
        (self.f0, self.certain) = (f0, sure);
        self.shield = self.sure.max(self.shield * SHIELD);
        if self.shield < 0.05 {
            self.shield = 0.0;
        }
    }

    /// Fills `over` for a frame with `power` per bin and smoothed `level` in dB.
    /// Only levels above `floor` count.
    pub fn compare(&mut self, power: &[f64; BINS], level: &[f64; BINS], floor: f64, threshold: f64) {
        self.over = [0.0; BINS];
        if self.sure == 0.0 {
            return;
        }
        let f0 = self.f0;
        let count = (((24000.0 - f0).min(20000.0) / f0) as usize).clamp(1, HARMONICS - 2);
        for h in 1..=count + 1 {
            let at = bin(h as f64 * f0);
            let p = strongest(&power[(at - 1).min(BINS)..(at + 2).min(BINS)]);
            self.partial[h] = 0.5 * db_fast(p.max(1e-20));
        }
        // Each harmonic's own bins, and how far it stands out of its neighbours.
        let half = ((f0 / BIN_HZ / 2.0) as usize).min(3);
        self.covered = [false; BINS];
        for h in 1..=count {
            let hz = h as f64 * f0;
            let at = bin(hz);
            let (a, b) = (at - half, (at + half + 1).min(BINS));
            self.covered[a..b].fill(true);
            if h < 2 || self.partial[h] <= floor {
                continue;
            }
            let (below, above) = (self.partial[h - 1], self.partial[h + 1]);
            // Nearer the louder neighbour than the mean, so a slope is not a peak.
            let envelope = 0.5 * (below + above) + 0.25 * (below - above).abs();
            let spread = 2.0 * f0 / (FORMANT_HZ + FORMANT_SHARE * hz);
            let natural = 0.5 * db_fast(1.0 + spread * spread);
            let over = self.partial[h] - envelope - natural - 0.5 * threshold - SPARE_DB;
            if over > 0.0 {
                self.over[a..b].fill(CUT_SHARE * over);
            }
        }
        // Between the harmonics: anything above both of the ones around it.
        let allowed = threshold.max(0.0);
        for k in 0..BINS {
            let position = k as f64 * BIN_HZ / f0;
            if self.covered[k] || level[k] <= floor || position <= 0.5 {
                continue;
            }
            let lower = (position as usize).clamp(1, count);
            let upper = (position as usize + 1).clamp(1, count);
            let over = level[k] - self.partial[lower].max(self.partial[upper]) - allowed;
            if over > 0.0 {
                self.over[k] = over;
            }
        }
    }
}
